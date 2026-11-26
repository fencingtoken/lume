import "./bootZoom";
import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "@fontsource-variable/newsreader";
import "@fontsource-variable/jetbrains-mono";
import "../styles/tokens.css";
import "../styles/base.css";
import "../styles/ui.css";
import "../styles/file-icons.css";
import "../styles/shell.css";
import "../styles/settings.css";
import "../styles/overlays.css";
import App from "./App";
import { installMotionPause } from "@/lib/motion";

installMotionPause();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
