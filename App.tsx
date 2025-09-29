// Reactおよび関連フック、Google GenAI SDKから必要なモジュールをインポートします。
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { GoogleGenAI, LiveSession, LiveServerMessage, Modality } from "@google/genai";

// アプリケーションで利用可能なテキスト読み上げの音声名を定義した定数配列です。
const AVAILABLE_VOICES = ['Zephyr', 'Puck', 'Charon', 'Luna', 'Nova', 'Kore', 'Fenrir','Leda', 'Orus','Aoede','Callirrhoe','Autonoe','Enceladus','Iapetus','Umbriel','Algieba','Despina','Erinome','Algenib','Rasalgethi','Laomedeia','Achernar','Alnilam','Schedar','Gacrux','Pulcherrima','Achird','Zubenelgenubi','Vindemiatrix','Sadachbia','Sadaltager','Sulafat'];

// --- 音声処理のためのヘルパー関数群 ---

/**
 * Base64でエンコードされた文字列を、バイナリデータを表現するUint8Arrayにデコードします。
 * これは、APIから受信した音声データをブラウザで扱える形式に変換するために使用されます。
 * @param base64 - デコード対象のBase64文字列。
 * @returns デコードされたバイナリデータを含むUint8Array。
 */
function decode(base64: string): Uint8Array {
  const binaryString = atob(base64); // Base64文字列をバイナリ文字列に変換します。
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i); // 各文字のキャラクターコードをUint8Arrayに格納します。
  }
  return bytes;
}

/**
 * APIから受信した生のPCM16形式の音声データ（Uint8Array）を、Web Audio APIで再生可能なAudioBufferに変換します。
 * @param data - デコードする生の音声データ (Uint8Array)。
 * @param ctx - 音声処理のコンテキストを提供するAudioContextインスタンス。
 * @param sampleRate - 音声データのサンプルレート（このアプリでは24000Hz）。
 * @param numChannels - 音声データのチャンネル数（このアプリでは1: モノラル）。
 * @returns 再生に使用できるAudioBufferオブジェクト。
 */
async function decodeAudioData(
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number,
  numChannels: number,
): Promise<AudioBuffer> {
  // Uint8Arrayのバッファを16ビット符号付き整数の配列として解釈します。
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels; // オーディオフレームの総数を計算します。
  // AudioBufferを生成します。チャンネル数、フレーム数、サンプルレートを指定します。
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      // 16ビット整数値を-1.0から1.0の範囲の浮動小数点数に正規化して、AudioBufferに設定します。
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

// アプリケーションのメインとなるReactコンポーネントです。
const App: React.FC = () => {
  // --- コンポーネントの状態を管理するReactフック (State) ---
  const [text, setText] = useState<string>('こんにちは！これは、Gemini Live API を使用したテキスト読み上げ機能のテストです。'); // ユーザーが入力する、読み上げ対象のテキスト。
  const [selectedVoice, setSelectedVoice] = useState<string>('Zephyr'); // ドロップダウンで選択されている音声名。
  const [isProcessing, setIsProcessing] = useState<boolean>(false); // 音声生成処理中かどうかを示すフラグ。UIのボタンなどを無効化するために使用します。
  const [status, setStatus] = useState<string>('準備完了'); // 現在の処理状況をユーザーに伝えるためのメッセージ。
  const [apiKeyMissing, setApiKeyMissing] = useState<boolean>(false); // APIキーが設定されていない場合にUIを制御するためのフラグ。

  // --- 再レンダリングをトリガーせずに値を保持するためのReactフック (Refs) ---
  const sessionRef = useRef<LiveSession | null>(null); // Gemini Live APIとの接続セッションを保持します。
  const outputAudioContextRef = useRef<AudioContext | null>(null); // Web Audio APIのAudioContextインスタンスを保持します。音声再生の核となります。
  const nextStartTimeRef = useRef<number>(0); // ストリーミング再生で、次の音声チャンクを再生すべき時間を記録します。
  const audioSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set()); // 現在再生中または再生待ちのAudioBufferSourceNodeを管理します。
  const cleanupTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null); // クリーンアップ処理の遅延実行に使われるタイマーIDを保持します。

  /**
   * セッションや音声関連のリソースを安全に解放し、アプリケーションの状態をリセットするクリーンアップ関数です。
   * useCallbackを使用して、この関数のインスタンスが不必要に再生成されるのを防ぎます。
   * @param finalStatus - クリーンアップ完了後にUIに表示する最終的なステータスメッセージ。
   */
  const cleanup = useCallback((finalStatus: string) => {
    console.log(`Cleanup called with status: ${finalStatus}`);
    
    // 既にスケジュールされているクリーンアップタイマーがあればキャンセルします。
    if (cleanupTimeoutRef.current) {
        clearTimeout(cleanupTimeoutRef.current);
        cleanupTimeoutRef.current = null;
    }
  
    // すべての音声チャンクの再生が完了するのを待ってから、最終的なクリーンアップ処理を実行します。
    const checkPlaybackEnd = () => {
      if (audioSourcesRef.current.size === 0) {
        // 再生中の音声ソースがなくなったら、状態をリセットし、セッションを閉じます。
        console.log('All audio playback finished. Finalizing cleanup.');
        setStatus(finalStatus);
        setIsProcessing(false);
        if (sessionRef.current) {
          sessionRef.current.close();
          console.log('Session closed.');
          sessionRef.current = null;
        }
      } else {
        // まだ再生中の音声がある場合は、UIに待機中であることを表示し、100ms後にもう一度確認します。
        setStatus(`再生完了を待っています... (残り: ${audioSourcesRef.current.size})`);
        cleanupTimeoutRef.current = setTimeout(checkPlaybackEnd, 100);
      }
    };
    checkPlaybackEnd();
  }, []);

  // コンポーネントが最初にマウントされた時と、アンマウントされる時に実行されるEffectフックです。
  useEffect(() => {
    // 環境変数からAPIキーが読み込めているかを確認します。
    if (!process.env.API_KEY) {
      setApiKeyMissing(true);
      setStatus('エラー: APIキーが設定されていません。');
    }
    // コンポーネントが破棄される（アンマウント）時に実行されるクリーンアップ関数です。
    return () => {
        if (sessionRef.current) {
            sessionRef.current.close(); // セッションを閉じる
        }
        if (outputAudioContextRef.current) {
            outputAudioContextRef.current.close().catch(console.error); // AudioContextを閉じる
        }
        audioSourcesRef.current.forEach(source => source.stop()); // すべての音声ソースを停止
        if (cleanupTimeoutRef.current) {
            clearTimeout(cleanupTimeoutRef.current); // クリーンアップタイマーをクリア
        }
    };
  }, []); // 空の依存配列は、このeffectがマウント時に一度だけ実行されることを意味します。

  /**
   * 「音声を生成」ボタンがクリックされたときに実行される非同期関数です。
   * この関数が、テキスト読み上げ処理全体の流れを制御します。
   */
  const handleSpeak = async () => {
    // 処理中、テキストが空、またはAPIキーがない場合は、処理を開始せずに早期リターンします。
    if (isProcessing || !text.trim() || apiKeyMissing) {
      return;
    }
    
    console.log('--- New TTS Request ---');
    setIsProcessing(true); // 処理中フラグを立て、UIを更新します。
    setStatus('初期化中...');
    
    try {
      // AudioContextが未作成または閉じられている場合、新しいインスタンスを生成します。
      // サンプルレートはGemini APIの出力に合わせて24000Hzに設定します。
      if (!outputAudioContextRef.current || outputAudioContextRef.current.state === 'closed') {
        console.log('Creating new AudioContext.');
        const AudioContext = window.AudioContext || (window as any).webkitAudioContext; // ブラウザ互換性のため
        outputAudioContextRef.current = new AudioContext({ sampleRate: 24000 });
      }
      // ユーザーの操作がないとAudioContextが中断状態になることがあるため、再開を試みます。
      if (outputAudioContextRef.current.state === 'suspended') {
        console.log('AudioContext is suspended, attempting to resume...');
        await outputAudioContextRef.current.resume();
        console.log('AudioContext resumed.');
      }

      // 新しいリクエストの前に、既存のセッションや再生中の音声をクリアします。
      sessionRef.current?.close();
      audioSourcesRef.current.forEach(source => source.stop());
      audioSourcesRef.current.clear();
      nextStartTimeRef.current = 0;
      
      // APIキーを使用してGoogle GenAIクライアントを初期化します。
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY! });
      
      setStatus('Geminiに接続中...');
      console.log('Connecting to Gemini...');

      // Gemini Live APIへの接続を開始します。モデルやコールバック、設定を指定します。
      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025', // 使用するモデル
        callbacks: { // ライフサイクルイベントに対するコールバック関数群
          // WebSocket接続が正常に開いたときに呼ばれます。
          onopen: () => {
            setStatus('接続完了。セットアップを待っています...');
            console.log('Session opened. Waiting for setup complete message.');
          },
          // サーバーから何らかのメッセージを受信したときに呼ばれます。
          onmessage: async (message: LiveServerMessage) => {
            console.log('onmessage received:', JSON.stringify(message, null, 2));

            // サーバーからエラーが返された場合の処理です。
            if (message.error) {
              console.error('API Message Error:', message.error);
              cleanup(`エラー: ${message.error.message || '不明なサーバーエラー'}`);
              return;
            }

            // サーバー側の準備が整ったことを示すメッセージの処理です。
            if (message.setupComplete) {
              setStatus('セットアップ完了。テキストを送信中...');
              console.log('Setup is complete. Sending text to trigger TTS.');
              
              try {
                // このタイミングで、読み上げてほしいテキストをサーバーに送信します。
                const session = await sessionPromise;
                session.sendRealtimeInput({ text: text });
                console.log(`Text sent after setup complete: "${text}"`);
              } catch (e) {
                console.error("Failed to send text:", e);
                cleanup(`エラー: ${(e as Error).message}`);
              }
              return; 
            }

            let hasAudio = false;

            // サーバーからのレスポンスに音声データが含まれている場合の処理です。
            if (message.serverContent?.modelTurn?.parts) {
              setStatus('音声データを受信、処理中...');
              for (const part of message.serverContent.modelTurn.parts) {
                if (part.inlineData?.data) {
                  hasAudio = true;
                  const base64EncodedAudioString = part.inlineData.data;
                  console.info('Audio data found in part. Decoding...');
                  
                  const outputAudioCtx = outputAudioContextRef.current;
                  if (outputAudioCtx) {
                    try {
                      // Base64音声データをデコードし、AudioBufferに変換します。
                      const decodedAudio = decode(base64EncodedAudioString);
                      const audioBuffer = await decodeAudioData(decodedAudio, outputAudioCtx, 24000, 1);
                      
                      // 音声が途切れないように、前のチャンクの再生終了時刻に合わせて次の再生をスケジュールします。
                      const scheduledTime = Math.max(nextStartTimeRef.current, outputAudioCtx.currentTime + 0.05);
                      
                      const source = outputAudioCtx.createBufferSource();
                      source.buffer = audioBuffer;
                      source.connect(outputAudioCtx.destination); // スピーカーに出力
                      
                      // 再生が終了したソースは管理セットから削除します。
                      source.addEventListener('ended', () => {
                        audioSourcesRef.current.delete(source);
                        console.log(`Audio chunk finished playing. Remaining sources: ${audioSourcesRef.current.size}`);
                      });
                      
                      source.start(scheduledTime); // 計算された時間に再生を開始
                      nextStartTimeRef.current = scheduledTime + audioBuffer.duration; // 次の開始時刻を更新
                      audioSourcesRef.current.add(source); // 現在再生中のソースとして管理
                      console.info(`Audio chunk scheduled to play at ${scheduledTime.toFixed(2)}s. New next start time: ${nextStartTimeRef.current.toFixed(2)}s`);
                    } catch (e) {
                      console.error("オーディオの処理に失敗しました:", e);
                      cleanup("エラー: オーディオデータのデコードに失敗しました。")
                    }
                  }
                }
              }
            }
          
            if (hasAudio) {
              setStatus('音声を受信中...');
            }

            // サーバーがこのターンのすべてのレスポンスを送信し終えたことを示すメッセージです。
            if (message.serverContent?.turnComplete) {
                console.log('Turn complete message received. Starting cleanup process.');
                cleanup('再生が完了しました。'); // 再生完了のクリーンアップ処理を開始します。
            }
          },
          // 接続で回復不能なエラーが発生したときに呼ばれます。
          onerror: (e: ErrorEvent) => {
            console.error('API接続エラー:', e);
            cleanup(`エラー: ${e.message || '接続に失敗しました'}`);
          },
          // 接続が閉じたときに呼ばれます。
          onclose: (e: CloseEvent) => {
            console.warn('API接続が閉じられました。', 'Code:', e.code, 'Reason:', e.reason, 'Was Clean:', e.wasClean);
            if (sessionRef.current) {
               cleanup(e.wasClean ? '準備完了' : `接続が予期せず終了しました (コード: ${e.code})`);
            }
          },
        },
        // APIに渡す設定オブジェクトです。
        config: {
          responseModalities: [Modality.AUDIO], // レスポンス形式として音声を要求します。
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: selectedVoice } }, // ユーザーが選択した音声を設定します。
          },
          // モデルに対するシステムレベルの指示です。これにより、モデルの応答スタイルを制御します。
          systemInstruction: `あなたはテキスト読み上げエンジンです。ユーザーから送られてきたテキストを、会話的なつなぎ言葉や前置き、結論などを一切加えず、明瞭かつ自然に読み上げてください。ただテキストを読むだけです。`,
        },
      });

      // 接続処理のPromiseを解決し、セッション参照に格納します。
      sessionRef.current = await sessionPromise;

    } catch (error) {
      console.error("TTSセッションの開始に失敗:", error);
      cleanup(`エラー: ${(error as Error).message}`);
    }
  };
  
  // --- UI描画のためのシンプルなReactコンポーネント群 ---

  // スピーカーのアイコンを表示するSVGコンポーネントです。
  const SpeakerIcon = () => (
    <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M11 5L6 9H2v6h4l5 4V5z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728" />
    </svg>
  );

  // 処理中に表示するローディングスピナーのSVGコンポーネントです。
  const LoadingSpinner = () => (
      <svg className="animate-spin h-5 w-5 mr-3 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
      </svg>
  );

  // このコンポーネントが実際に画面に描画するJSX（UI構造）です。
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-blue-900/50 to-gray-900 flex items-center justify-center p-4 font-sans">
      <div className="w-full max-w-2xl bg-gray-800/50 backdrop-blur-sm border border-gray-700 rounded-2xl shadow-2xl p-8 space-y-6">
        <div className="text-center">
            <h1 className="text-4xl font-bold text-white">Gemini テキスト読み上げ</h1>
            <p className="text-blue-300 mt-2">Gemini Live API を使用してテキストを自然な音声に変換します</p>
        </div>
        
        {/* APIキーが見つからない場合、エラーメッセージを表示します。 */}
        {apiKeyMissing ? (
            <div className="bg-red-900/50 border border-red-700 text-red-200 px-4 py-3 rounded-lg text-center">
                <strong>設定エラー:</strong> `API_KEY` 環境変数が設定されていません。
            </div>
        ) : (
            <>
                {/* ユーザーがテキストを入力するためのテキストエリアです。 */}
                <div className="flex flex-col space-y-4">
                    <label htmlFor="text-input" className="text-lg font-semibold text-gray-300">テキストを入力</label>
                    <textarea
                        id="text-input"
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        className="w-full h-40 p-4 bg-gray-900/70 border border-gray-600 rounded-lg text-white placeholder-gray-400 focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200 resize-none"
                        placeholder="読み上げるテキストを入力してください..."
                        disabled={isProcessing} // 処理中は無効化
                    />
                </div>

                {/* 音声を選択するためのドロップダウンメニューです。 */}
                <div className="flex flex-col space-y-2">
                    <label htmlFor="voice-select" className="text-lg font-semibold text-gray-300">音声を選択</label>
                    <select
                        id="voice-select"
                        value={selectedVoice}
                        onChange={(e) => setSelectedVoice(e.target.value)}
                        disabled={isProcessing} // 処理中は無効化
                        className="w-full p-3 bg-gray-900/70 border border-gray-600 rounded-lg text-white focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200"
                    >
                        {AVAILABLE_VOICES.map(voice => (
                            <option key={voice} value={voice}>{voice}</option>
                        ))}
                    </select>
                </div>
                
                {/* 音声生成を開始するボタンと、現在のステータスを表示するテキストです。 */}
                <div className="flex flex-col items-center space-y-4 pt-2">
                    <button
                        onClick={handleSpeak}
                        disabled={isProcessing || !text.trim()} // 処理中またはテキストが空の場合は無効化
                        className="w-full flex items-center justify-center bg-blue-600 hover:bg-blue-700 disabled:bg-gray-500 disabled:cursor-not-allowed text-white font-bold py-3 px-4 rounded-lg transition duration-300 transform hover:scale-105 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-900 focus:ring-blue-500"
                    >
                        {isProcessing ? <LoadingSpinner /> : <SpeakerIcon />} 
                        {isProcessing ? '処理中...' : '音声を生成'} 
                    </button>
                    <p className="text-sm text-gray-400 h-5">{status}</p>
                </div>
            </>
        )}
      </div>
    </div>
  );
};

// Appコンポーネントをエクスポートして、他のファイル（index.tsxなど）から利用できるようにします。
export default App;
