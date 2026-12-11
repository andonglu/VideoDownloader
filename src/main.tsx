import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initUiLang } from "./services/uiI18n";
import "./index.css";

void initUiLang();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
