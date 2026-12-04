import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerServiceWorker } from "./lib/push";
import { store } from "./state/store";
import "./styles.css";

// E2E / 调试：暴露只读快照，不改变生产行为
(window as unknown as { __cdStore?: { getSnapshot: () => unknown } }).__cdStore = store;

const el = document.getElementById("root");
if (el) createRoot(el).render(<StrictMode><App /></StrictMode>);
void registerServiceWorker();
