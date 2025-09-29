
// 必要なライブラリをインポート
import React from 'react';
import ReactDOM from 'react-dom/client';
// メインのAppコンポーネントをインポート
import App from './App';

// HTML内のルート要素を取得
const rootElement = document.getElementById('root');
if (!rootElement) {
  // ルート要素が見つからない場合はエラーをスロー
  throw new Error("Could not find root element to mount to");
}

// Reactのルートを作成し、アプリケーションをレンダリング
const root = ReactDOM.createRoot(rootElement);
root.render(
  // StrictModeを有効にして、潜在的な問題を検出
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
