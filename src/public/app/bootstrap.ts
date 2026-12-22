import ReactDOM from "react-dom/client";
import { App } from "./App";
import { useThemeStore } from "./stores/themeStore";

// Follows the system and other tabs from here on; index.html has already drawn the theme.
useThemeStore.getState().init();

type AppGlobals = { ReactDOM: typeof ReactDOM; App: typeof App };
const g = globalThis as typeof globalThis & AppGlobals;
g.ReactDOM = ReactDOM;
g.App = App;
