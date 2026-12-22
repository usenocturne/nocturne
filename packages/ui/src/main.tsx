import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/common/ErrorBoundary";
import ErrorScreen from "./components/common/ErrorScreen";
import "./index.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("Nocturne UI root element is missing");
}

ReactDOM.createRoot(root).render(
  <ErrorBoundary fallback={<ErrorScreen />}>
    <App />
  </ErrorBoundary>,
);
