import "./index.css";

import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";

const Landing = lazy(() => import("@/landing/Landing").then((m) => ({ default: m.Landing })));
const App = lazy(() => import("@/app/App"));
const Docs = lazy(() => import("@/docs/Docs"));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Suspense fallback={<div className="min-h-svh bg-bg" />}>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/docs/:slug?" element={<Docs />} />
          <Route path="/*" element={<App />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  </StrictMode>,
);
