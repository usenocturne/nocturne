import { useState } from "react";
import { CarThingIcon } from "./icons";

const ErrorScreen = () => {
  const [isReloading, setIsReloading] = useState(false);

  const handleReload = async () => {
    setIsReloading(true);
    try {
      // Reloading while the daemon is down would strand the kiosk on
      // Chromium's own error page.
      const response = await fetch("/", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`UI server responded with ${response.status}`);
      }
      window.location.reload();
    } catch (error) {
      console.error("Failed to reload the UI:", error);
      setIsReloading(false);
    }
  };

  return (
    <div
      className="flex h-screen flex-col items-center justify-center"
      role="alert"
    >
      <CarThingIcon className="h-16 w-auto mb-2" />
      <h3 className="text-[36px] font-[560] text-white tracking-tight">
        Something Went Wrong
      </h3>
      <p className="text-[24px] font-[560] text-white/60 tracking-tight">
        This screen could not be loaded
      </p>
      <button
        onClick={handleReload}
        disabled={isReloading}
        autoFocus
        className="mt-6 bg-white/10 rounded-xl px-6 py-3 border border-white/10 focus:outline-none disabled:opacity-60"
      >
        <span className="text-[28px] font-[560] text-white tracking-tight">
          {isReloading ? "Reloading..." : "Reload"}
        </span>
      </button>
    </div>
  );
};

export default ErrorScreen;
