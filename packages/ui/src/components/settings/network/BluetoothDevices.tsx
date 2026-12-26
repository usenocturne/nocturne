import type { BluetoothDevice } from "../../../types";
import React, { useState, useEffect, useRef } from "react";
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  DialogBackdrop,
} from "@headlessui/react";
import { useBluetooth, useDeviceInfo } from "../../../hooks/useNocturned";

const BluetoothDevices = () => {
  const {
    devices,
    loading,
    error,
    fetchDevices,
    connectDeviceNoRetry,
    disconnectDevice,
    forgetDevice,
    startDiscovery,
    stopDiscovery,
  } = useBluetooth();
  const { deviceInfo } = useDeviceInfo();

  const [showForgetDialog, setShowForgetDialog] = useState(false);
  const [selectedDevice, setSelectedDevice] = useState<string | null>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchStart = useRef<React.Touch | null>(null);

  const clearLongPressTimer = () => {
    touchStart.current = null;
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  useEffect(() => clearLongPressTimer, []);

  useEffect(() => {
    const initialize = async () => {
      await startDiscovery();
      await fetchDevices(true);
    };

    void initialize();

    return () => {
      void stopDiscovery();
    };
  }, [startDiscovery, fetchDevices, stopDiscovery]);

  const handleConnect = async (deviceAddress: string) => {
    await connectDeviceNoRetry(deviceAddress);
  };

  const handleDisconnect = async (deviceAddress: string) => {
    await disconnectDevice(deviceAddress);
  };

  const handleForget = () => {
    if (selectedDevice) {
      const address = selectedDevice;
      setShowForgetDialog(false);
      setSelectedDevice(null);
      void forgetDevice(address);
    }
  };

  const handleCardPress = (device: BluetoothDevice, touch?: React.Touch) => {
    const address = device.address;
    if (!address) return;
    clearLongPressTimer();
    touchStart.current = touch ?? null;
    longPressTimer.current = setTimeout(() => {
      longPressTimer.current = null;
      setSelectedDevice(address);
      setShowForgetDialog(true);
    }, 800);
  };

  const handleTouchMove = (event: React.TouchEvent) => {
    const start = touchStart.current;
    const touch = event.touches[0];
    if (
      start &&
      touch &&
      Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) >
        8
    ) {
      clearLongPressTimer();
    }
  };

  const handleButtonClick = (
    e: React.MouseEvent<HTMLButtonElement>,
    device: BluetoothDevice,
  ) => {
    if (!device.address) return;
    e.stopPropagation();

    if (device.connected) {
      handleDisconnect(device.address);
    } else {
      handleConnect(device.address);
    }
  };

  const renderContent = () => {
    if (loading) {
      return (
        <div className="space-y-4">
          <div className="h-12 bg-white/10 w-1/2 rounded-lg animate-pulse"></div>
          <div className="h-24 bg-white/10 rounded-xl animate-pulse"></div>
          <div className="h-24 bg-white/10 rounded-xl animate-pulse"></div>
        </div>
      );
    }

    if (devices.length === 0) {
      return (
        <div className="bg-white/10 rounded-xl p-8 text-center border border-white/10">
          <p className="text-[32px] font-[580] text-white tracking-tight">
            No Devices Found
          </p>
          <p className="text-[24px] font-[560] text-white/60 tracking-tight mt-2">
            Connect to "{deviceInfo?.device || "Nocturne"}" in your phone's
            Bluetooth settings.
          </p>
        </div>
      );
    }

    return devices.map((device) => (
      <div
        key={device.address}
        onTouchStart={(event) => handleCardPress(device, event.touches[0])}
        onTouchMove={handleTouchMove}
        onTouchCancel={clearLongPressTimer}
        onMouseDown={() => handleCardPress(device)}
        onTouchEnd={clearLongPressTimer}
        onMouseUp={clearLongPressTimer}
        onMouseLeave={clearLongPressTimer}
        className="bg-white/10 rounded-xl p-6 select-none border border-white/10"
      >
        <div className="flex justify-between items-center">
          <div className="min-w-0 flex-1">
            <h4 className="text-[28px] font-[580] text-white tracking-tight truncate pr-4">
              {device?.device_info?.name ||
                device.name ||
                device.alias ||
                device.address}
            </h4>
            {device.connected && (
              <p className="text-[24px] font-[560] text-white/60 tracking-tight mt-1">
                Connected
              </p>
            )}
          </div>
          <button
            onTouchStart={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(e) => handleButtonClick(e, device)}
            className="bg-white/10 hover:bg-white/20 transition-colors duration-200 rounded-xl px-6 py-3 min-w-[160px] border border-white/10"
          >
            <span className="text-[24px] font-[580] text-white tracking-tight">
              {device.connected ? "Disconnect" : "Connect"}
            </span>
          </button>
        </div>
      </div>
    ));
  };

  return (
    <div className="space-y-4" data-bluetooth-settings>
      <h3 className="text-[32px] font-[580] text-white tracking-tight">
        Devices
      </h3>

      <div className="space-y-4">{renderContent()}</div>

      {showForgetDialog && (
        <Dialog
          open={showForgetDialog}
          onClose={() => {
            setShowForgetDialog(false);
            setSelectedDevice(null);
          }}
          className="relative z-50"
        >
          <DialogBackdrop
            transition
            className="fixed inset-0 bg-black/60 transition-opacity data-[closed]:opacity-0 data-[enter]:duration-300 data-[leave]:duration-200 data-[enter]:ease-out data-[leave]:ease-in"
          />

          <div className="fixed inset-0 z-50 w-screen overflow-y-auto">
            <div
              className="flex min-h-full items-end justify-center p-4 text-center sm:items-center sm:p-0"
              style={{ fontFamily: "var(--font-inter)" }}
            >
              <DialogPanel
                transition
                className="relative transform overflow-hidden rounded-[17px] bg-[#161616] px-0 pb-0 pt-5 text-left shadow-xl transition-all data-[closed]:translate-y-4 data-[closed]:opacity-0 data-[enter]:duration-300 data-[leave]:duration-200 data-[enter]:ease-out data-[leave]:ease-in sm:my-8 sm:w-full sm:max-w-[36rem] data-[closed]:sm:translate-y-0 data-[closed]:sm:scale-95"
              >
                <div>
                  <div className="text-center">
                    <DialogTitle
                      as="h3"
                      className="text-[36px] font-[560] tracking-tight text-white"
                    >
                      Forget Device?
                    </DialogTitle>
                    <div className="mt-2">
                      <p className="text-[28px] font-[560] tracking-tight text-white/60">
                        Pair this device again to use it.
                      </p>
                    </div>
                  </div>
                </div>
                <div className="mt-5 sm:grid sm:grid-flow-row-dense sm:grid-cols-2 sm:gap-0 border-t border-slate-100/25">
                  <button
                    type="button"
                    onClick={() => {
                      setShowForgetDialog(false);
                      setSelectedDevice(null);
                    }}
                    className="inline-flex w-full justify-center px-3 py-3 text-[28px] font-[560] tracking-tight text-[#6c8bd5] shadow-sm sm:col-start-1 border-r border-slate-100/25 bg-transparent hover:bg-white/5 focus:outline-none"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleForget}
                    className="mt-3 inline-flex w-full justify-center px-3 py-3 text-[28px] font-[560] tracking-tight text-[#fe3b30] shadow-sm sm:col-start-2 sm:mt-0 bg-transparent hover:bg-white/5 focus:outline-none"
                  >
                    Forget
                  </button>
                </div>
              </DialogPanel>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
};

export default BluetoothDevices;
