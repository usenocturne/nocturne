import { useState, useEffect, useCallback, useRef } from "react";
import { useSettings } from "../contexts/SettingsContext";
import { getErrorMessage } from "../utils/helpers";
import type {
  AppSubscribedState as SubscribedState,
  BluetoothDevice,
  PairingRequest,
  WsMessage,
} from "../types";

type Listener<T> = (state: T) => void;
type AppReadyState = {
  ready: boolean;
  platform: string | null;
  generation: number;
};
export type AppSession = {
  readonly device: string | null;
  readonly platform: string | null;
};

const DEVICE_TIME_SYNC_RETRY_DELAY_MS = 1000;

export type PhoneNetworkStatus = "unknown" | "connected" | "disconnected";
type BluetoothConnectionSnapshot = {
  connected: boolean;
  devices: Array<
    Pick<BluetoothDevice, "address" | "connected"> & { isConnector: boolean }
  >;
};
type BluetoothDevicesListResponse = {
  payload?: BluetoothDevice[];
  result?: {
    payload?: BluetoothDevice[];
  };
};
type BluetoothPairingUiUpdate =
  | { action: "show"; request: PairingRequest }
  | { action: "clear"; requestId?: string; address?: string }
  | null;
type BluetoothPresentationStateOptions = {
  showTutorial: boolean;
  pairingRequest: PairingRequest | null;
  showTetheringScreen: boolean;
  hasActiveSession: boolean;
  hasFetchedInitialDevices: boolean;
  isReconnectPending: boolean;
  showExhaustedReconnectScreen: boolean;
};
type GlobalWsListener = {
  id: string;
  onMessage?: (data: WsMessage) => void;
  onOpen?: (socket: WebSocket) => void;
  onClose?: () => void;
  onError?: (error: Event) => void;
};
type PendingWsRequest<T = unknown> = {
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  method: string;
};
type DeviceConnectResult = {
  connected?: boolean;
  status?: string;
  error?: string;
};
type ConnectFacade = { ok: boolean; json: () => Promise<DeviceConnectResult> };
type BtReconnectSnapshot = {
  attempts: number;
  inProgress: boolean;
  pending: boolean;
  exhausted: boolean;
};
type ConnectQueueEntry = {
  deviceAddress: string;
  options: Record<string, unknown>;
  resolve: (value: ConnectFacade) => void;
  reject: (reason?: unknown) => void;
};
type BluetoothDiscoverySender = (discoverable: boolean) => Promise<void>;

export const createBluetoothDiscoveryCoordinator = (
  send: BluetoothDiscoverySender,
) => {
  const owners = new Set<symbol>();
  let desired = false;
  let applied: boolean | null = null;
  let transition: Promise<void> = Promise.resolve();

  const reconcile = () => {
    transition = transition
      .catch(() => undefined)
      .then(async () => {
        while (applied !== desired) {
          const next = desired;
          await send(next);
          applied = next;
        }
      });
    return transition;
  };

  return {
    acquire(owner: symbol) {
      owners.add(owner);
      desired = true;
      return reconcile();
    },
    release(owner: symbol) {
      if (!owners.delete(owner)) return transition;
      desired = owners.size > 0;
      return reconcile();
    },
    disconnected() {
      applied = null;
    },
    connected() {
      return reconcile();
    },
  };
};

const API_BASE = "http://localhost:5000";

/** @typedef {import("@schema/bt_only").AppReadyEvent} AppReadyEvent */
/** @typedef {import("@schema/bt_only").SubscriptionUpdatedEvent} SubscriptionUpdatedEvent */
/** @typedef {import("@schema/bt_only").NetworkStatusEvent} NetworkStatusEvent */
/** @typedef {import("@schema/bt_only").NotificationShowEvent} NotificationShowEvent */

const firstDefined = (...values: unknown[]) =>
  values.find((value) => value !== undefined);

const asUnknownRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;

export const normalizeAppEntitlementState = (
  value: unknown,
): SubscribedState => {
  const data = asUnknownRecord(value) ?? {};
  const status = firstDefined(
    data.subscriptionStatus,
    data.subscription_status,
  );
  const hasLifetime = firstDefined(data.hasLifetime, data.has_lifetime);
  const isAdmin = firstDefined(data.isAdmin, data.is_admin);
  const entitlementsVerified = firstDefined(
    data.entitlementsVerified,
    data.entitlements_verified,
  );

  return {
    subscribed: data.subscribed === true,
    status: typeof status === "string" && status.length > 0 ? status : null,
    hasLifetime: hasLifetime === true,
    isAdmin: isAdmin === true,
    entitlementsVerified: entitlementsVerified === true,
  };
};

export const mergeAppEntitlementUpdate = (
  current: SubscribedState,
  value: unknown,
): SubscribedState => {
  const data = asUnknownRecord(value) ?? {};
  const status = firstDefined(
    data.subscriptionStatus,
    data.subscription_status,
  );
  const hasLifetime = firstDefined(data.hasLifetime, data.has_lifetime);
  const isAdmin = firstDefined(data.isAdmin, data.is_admin);
  const entitlementsVerified = firstDefined(
    data.entitlementsVerified,
    data.entitlements_verified,
  );

  return {
    subscribed: Object.prototype.hasOwnProperty.call(data, "subscribed")
      ? data.subscribed === true
      : current.subscribed,
    status:
      status === undefined
        ? current.status
        : typeof status === "string" && status.length > 0
          ? status
          : null,
    hasLifetime:
      hasLifetime === undefined ? current.hasLifetime : hasLifetime === true,
    isAdmin: isAdmin === undefined ? current.isAdmin : isAdmin === true,
    entitlementsVerified:
      entitlementsVerified === undefined
        ? current.entitlementsVerified
        : entitlementsVerified === true,
  };
};

export const getWsRequestError = (
  message: WsMessage,
  result: unknown,
): string | null => {
  const resultError = asUnknownRecord(result)?.error;
  const error = message.type === "error" ? message.error : resultError;
  const candidate = error ?? message.error;
  if (candidate === undefined || candidate === null) return null;
  if (typeof candidate === "string") return candidate;
  const detail = asUnknownRecord(candidate)?.message;
  return typeof detail === "string" ? detail : "Request failed";
};

export interface NocturneDeviceInfo {
  device?: string;
  version?: string;
  fullVersion?: string;
  imageVersion?: string;
  bandaidVersion?: string;
  buildDate?: string;
  gitHash?: string;
  serialNumber?: string;
}
export const normalizeDeviceInfoResponse = (
  value: unknown,
): NocturneDeviceInfo | null => {
  const info = asUnknownRecord(value);
  if (!info) return null;
  const text = (value: unknown) =>
    typeof value === "string" ? value : undefined;
  return {
    ...info,
    device: text(info.device),
    version: text(info.version),
    fullVersion: text(info.fullVersion ?? info.full_version),
    imageVersion: text(info.imageVersion ?? info.image_version),
    bandaidVersion: text(info.bandaidVersion ?? info.bandaid_version),
    buildDate: text(info.buildDate ?? info.build_date),
    gitHash: text(info.gitHash ?? info.git_hash),
    serialNumber: text(info.serialNumber ?? info.serial_number),
  };
};

const booleanOrNull = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : null;

const cleanDeviceVersion = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const version = value.trim().replace(/^v/, "");
  return version || null;
};

export const normalizeDeviceVersionResponse = (value: unknown) => {
  const info = asUnknownRecord(value);
  return {
    version: cleanDeviceVersion(info?.version),
    shortVersion: cleanDeviceVersion(info?.shortVersion ?? info?.short_version),
    imageVersion: cleanDeviceVersion(info?.imageVersion ?? info?.image_version),
    bandaidVersion: cleanDeviceVersion(
      info?.bandaidVersion ?? info?.bandaid_version,
    ),
    imageRestartPending: booleanOrNull(
      info?.imageRestartPending ?? info?.image_restart_pending,
    ),
    componentActivationPending: booleanOrNull(
      info?.componentActivationPending ?? info?.component_activation_pending,
    ),
  };
};

export const isConnectorPlatform = (platform: string | null | undefined) =>
  platform === "web" || platform === "macos";

export const shouldAutomaticallyReconnectPlatform = (
  _platform: string | null | undefined,
) => true;

const pairingAddress = (event: Record<string, unknown>) => {
  if (typeof event.address === "string" && event.address) return event.address;
  if (typeof event.device !== "string") return undefined;
  const match = /\/dev_((?:[\da-f]{2}_){5}[\da-f]{2})$/i.exec(event.device);
  return match?.[1].replace(/_/g, ":");
};

export const getBluetoothPairingUiUpdate = (
  topic: unknown,
  value: unknown,
): BluetoothPairingUiUpdate => {
  const event = asUnknownRecord(value) ?? {};

  if (topic === "bluetooth.agent") {
    if (event.event === "cancel" || event.event === "release") {
      return {
        action: "clear",
        ...(typeof event.request_id === "string"
          ? { requestId: event.request_id }
          : {}),
      };
    }

    if (event.type === "bluetooth_pin" || event.event === "request_pin_code") {
      const pin = [event.pin, event.pincode].find(
        (candidate): candidate is string =>
          typeof candidate === "string" && candidate.length > 0,
      );
      return {
        action: "show",
        request: {
          pairingKey: typeof pin === "string" ? pin : "",
          ...(typeof event.request_id === "string" &&
          event.request_id.length > 0
            ? { requestId: event.request_id }
            : {}),
          address: pairingAddress(event),
          name: typeof event.name === "string" ? event.name : undefined,
        },
      };
    }
  }

  if (
    (topic === "bluetooth.pairing" &&
      (event.type === "pairing_succeeded" || event.event === "paired")) ||
    (topic === "bluetooth.connection" &&
      event.event === "connection_established")
  ) {
    const address = [event.address, event.device].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    return { action: "clear", ...(address ? { address } : {}) };
  }

  return null;
};

export const applyBluetoothPairingUiUpdate = (
  current: PairingRequest | null,
  update: BluetoothPairingUiUpdate,
): PairingRequest | null => {
  if (update?.action === "show") return update.request;
  if (update?.action !== "clear" || !current) return current;
  if (update.requestId && update.requestId !== current.requestId)
    return current;
  if (update.address) {
    if (!current.address) return current.requestId ? current : null;
    if (update.address.toUpperCase() !== current.address.toUpperCase())
      return current;
  }
  return null;
};

export const getBluetoothPresentationState = ({
  showTutorial,
  pairingRequest,
  showTetheringScreen,
  hasActiveSession,
  hasFetchedInitialDevices,
  isReconnectPending,
  showExhaustedReconnectScreen,
}: BluetoothPresentationStateOptions) => ({
  showConnectionLostScreen:
    !showTutorial &&
    ((!hasActiveSession && hasFetchedInitialDevices && !isReconnectPending) ||
      showExhaustedReconnectScreen),
  showPairingOverlay:
    !showTetheringScreen && !showTutorial && pairingRequest !== null,
});

export const isMacosConnectorDevice = (
  device: BluetoothDevice | null | undefined,
) => {
  if (!device) return false;
  const connectionTypes = [
    device.device_type,
    device.deviceType,
    device.connection_type,
    device.connectionType,
  ];
  return connectionTypes.some(
    (value) =>
      typeof value === "string" && value.toLowerCase() === "macos_connector",
  );
};

export const hasConnectedMacosConnector = (devices: BluetoothDevice[] = []) =>
  devices.some(
    (device) =>
      device?.connected === true &&
      (device.isConnector === true || isMacosConnectorDevice(device)),
  );

const generateUUID = () => crypto.randomUUID();

let globalWsRef: WebSocket | null = null;
let globalWsListeners: GlobalWsListener[] = [];
let wsListenerSequence = 0;

export const createWsListenerId = (prefix: string) =>
  `${prefix}-${Date.now()}-${++wsListenerSequence}`;

let wsInitialized = false;
const pendingWsRequests = new Map<string, PendingWsRequest>();
let appReady = false;
let appReadyPlatform: string | null = null; // ios, android, web, or macos
let appReadyGeneration = 0;
const appReadySubscribers = new Set<Listener<AppReadyState>>();
let appSession: AppSession | null = null;
const NO_COMPANION_ENTITLEMENTS: SubscribedState = {
  subscribed: null,
  status: null,
  hasLifetime: false,
  isAdmin: false,
  entitlementsVerified: false,
};
let appEntitlements = NO_COMPANION_ENTITLEMENTS;
const appSubscribedSubscribers = new Set<Listener<SubscribedState>>();
let spotifyAuthenticated = false;
const spotifyAuthSubscribers = new Set<Listener<boolean>>();
let spotifySkipped = false;
const spotifySkippedSubscribers = new Set<Listener<boolean>>();
let phoneNetworkStatus: PhoneNetworkStatus = "unknown";
const phoneNetworkSubscribers = new Set<Listener<PhoneNetworkStatus>>();

let wsReconnectAttempts = 0;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsReconnectInProgress = false;
const WS_RECONNECT_BASE_INTERVAL = 1000;
const WS_RECONNECT_MAX_INTERVAL = 30000;

let pendingDevicesListWsPromise: Promise<BluetoothDevicesListResponse> | null =
  null;
let lastDevicesListCache: {
  resp: BluetoothDevicesListResponse;
  timestamp: number;
} | null = null;
const DEVICES_LIST_CACHE_TTL_MS = 3000;
let isConnectRequestInProgress = false;
let connectRequestQueue: ConnectQueueEntry[] = [];

let bluetoothConnectionState: BluetoothConnectionSnapshot = {
  connected: false,
  devices: [],
};

let reconnectionExhausted = false;
const manualDisconnects = new Set<string>();

const bluetoothConnectionSubscribers = new Set<
  Listener<BluetoothConnectionSnapshot>
>();
let btReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let btReconnectAttempts = 0;
let btReconnectInProgress = false;
let btReconnectCancelled = false;
let btReconnectPending = false;
const BT_RECONNECT_BASE_INTERVAL = 2000;
const BT_RECONNECT_MAX_INTERVAL = 60000;
const BT_RECONNECT_INITIAL_DELAY = 1000;
const BT_RECONNECT_EXP_CAP = 30;
const btReconnectSubscribers = new Set<Listener<BtReconnectSnapshot>>();
const BT_RECONNECT_SETTLE_MS = 5000;
const BT_RECONNECT_WATCHDOG_MS = 10000;
let btReconnectSettleTimer: ReturnType<typeof setTimeout> | null = null;
let btReconnectSettleDevice: string | null = null;
let btReconnectSettleStartedAt = 0;
let btReconnectWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let btReconnectCycleSignature: string | null = null;
let btReconnectCycle: string[] = [];
let btReconnectCycleIndex = 0;
const btConnectionTypeByDevice = new Map<string, string>();
let lastAppReadyAt = 0;
const btActiveSessions = new Set<string>();
let lastBtSessionClosedAt = 0;
let lastBtLinkDownAt = 0;
let appLaunchRequested = false;
const APP_RELAUNCH_NEW_DRIVE_GAP_MS = 600000;
const DEVICE_PLATFORM_STORAGE_PREFIX = "nocturneBluetoothPlatform:";

const devicePlatformStorageKey = (address: string) =>
  `${DEVICE_PLATFORM_STORAGE_PREFIX}${address.toUpperCase()}`;

const rememberDevicePlatform = (address: string, platform: string) => {
  localStorage.setItem(devicePlatformStorageKey(address), platform);
};

const getRememberedDevicePlatform = (address: string) =>
  localStorage.getItem(devicePlatformStorageKey(address));

const activeAddressForPlatform = (platform: string | null) => {
  const expectedConnectionType =
    platform === "ios" ? "iap2" : platform === "android" ? "spp" : null;
  const candidates = [...btActiveSessions].filter(
    (address) =>
      expectedConnectionType === null ||
      btConnectionTypeByDevice.get(address) === expectedConnectionType,
  );
  if (candidates.length === 1) return candidates[0];

  const lastAddress = localStorage.getItem("lastConnectedBluetoothDevice");
  if (candidates.length === 0) return lastAddress;
  return lastAddress && candidates.includes(lastAddress) ? lastAddress : null;
};

const rememberActiveDevicePlatform = (platform: string | null) => {
  if (!platform) return;
  const activeAddress = activeAddressForPlatform(platform);
  if (activeAddress) rememberDevicePlatform(activeAddress, platform);
};

const hasLiveBtSessionEvidence = (address: string) =>
  btActiveSessions.has(address) ||
  (lastAppReadyAt > 0 && lastAppReadyAt >= lastBtSessionClosedAt);

export const selectLiveBtSession = (
  sessions: Iterable<string>,
  lastAddress: string | null,
) => {
  const addresses = [...sessions];
  if (lastAddress && addresses.includes(lastAddress)) return lastAddress;
  return addresses.at(-1) ?? null;
};

const adoptLiveBtSession = () => {
  const lastAddress = localStorage.getItem("lastConnectedBluetoothDevice");
  const liveAddress = selectLiveBtSession(btActiveSessions, lastAddress);
  if (liveAddress && liveAddress !== lastAddress) {
    localStorage.setItem("lastConnectedBluetoothDevice", liveAddress);
  }
  return liveAddress;
};

const getDevicesFromListResponse = (value: unknown): BluetoothDevice[] => {
  const response = asUnknownRecord(value);
  const result = asUnknownRecord(response?.result);
  const list = response?.payload ?? result?.payload;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    const device = asUnknownRecord(item);
    if (!device || typeof device.address !== "string") return [];
    const info = asUnknownRecord(device.device_info);
    return [
      {
        ...device,
        address: device.address,
        name: typeof device.name === "string" ? device.name : undefined,
        alias: typeof device.alias === "string" ? device.alias : undefined,
        connected: device.connected === true,
        paired: device.paired === true,
        trusted: device.trusted === true,
        rssi: typeof device.rssi === "number" ? device.rssi : null,
        icon: typeof device.icon === "string" ? device.icon : null,
        device_info: info
          ? {
              ...info,
              name: typeof info.name === "string" ? info.name : undefined,
            }
          : undefined,
      },
    ];
  });
};

const findDeviceByAddress = (
  devices: BluetoothDevice[],
  address: string | null,
): BluetoothDevice | null =>
  (Array.isArray(devices) ? devices : []).find(
    (device) => device?.address === address,
  ) || null;

const getDeviceConnectOptions = (
  device: BluetoothDevice | null,
): Record<string, unknown> => {
  if (!device) {
    return {};
  }

  const options: Record<string, unknown> = {};
  const channel = Number(device.channel);
  if (Number.isInteger(channel) && channel > 0) {
    options.channel = channel;
  }

  const deviceType = device.device_type || device.deviceType;
  if (deviceType) {
    options.device_type = deviceType;
  }

  return options;
};

const getReconnectableDeviceAddresses = (devices: BluetoothDevice[] = []) => {
  const seen = new Set<string>();
  const addresses: string[] = [];

  (Array.isArray(devices) ? devices : []).forEach((device) => {
    const address = device?.address;
    if (!address || address === "unknown" || seen.has(address)) {
      return;
    }
    seen.add(address);
    addresses.push(address);
  });

  return addresses;
};

const buildBtReconnectCycle = (
  devices: BluetoothDevice[],
  lastDeviceAddress: string | null,
) => {
  const linked = devices.filter((device) => device.connected);
  const addresses = getReconnectableDeviceAddresses(
    linked.length > 0 ? linked : devices,
  );
  const signatureAddresses = [...addresses].sort();
  const lastDeviceIsReconnectable =
    !!lastDeviceAddress && addresses.includes(lastDeviceAddress);
  const cycle = lastDeviceIsReconnectable
    ? [
        lastDeviceAddress,
        lastDeviceAddress,
        ...addresses.filter((address) => address !== lastDeviceAddress),
      ]
    : addresses;

  return {
    cycle,
    signature: `${lastDeviceAddress || ""}|${signatureAddresses.join("|")}`,
  };
};

const resetBtReconnectCycle = () => {
  btReconnectCycleSignature = null;
  btReconnectCycle = [];
  btReconnectCycleIndex = 0;
};

const getNextBtReconnectAddress = (
  devices: BluetoothDevice[],
  lastDeviceAddress: string | null,
) => {
  const { cycle, signature } = buildBtReconnectCycle(
    devices,
    lastDeviceAddress,
  );

  if (btReconnectCycleSignature !== signature) {
    btReconnectCycleSignature = signature;
    btReconnectCycle = cycle;
    btReconnectCycleIndex = 0;
  } else if (btReconnectCycle.length === 0) {
    btReconnectCycle = cycle;
  }

  if (btReconnectCycleIndex >= btReconnectCycle.length) {
    btReconnectCycleIndex = 0;
  }

  if (btReconnectCycle.length === 0) {
    return null;
  }

  const address = btReconnectCycle[btReconnectCycleIndex];
  btReconnectCycleIndex = (btReconnectCycleIndex + 1) % btReconnectCycle.length;
  return address;
};

const normalizeDevicesForState = (devices: BluetoothDevice[] = []) =>
  (Array.isArray(devices) ? devices : []).map((device) => ({
    address: device?.address,
    connected: Boolean(device?.connected),
    isConnector: isMacosConnectorDevice(device),
  }));

const didBluetoothStateChange = (
  nextDevices: BluetoothConnectionSnapshot["devices"],
) => {
  const prev = bluetoothConnectionState.devices;
  if (prev.length !== nextDevices.length) return true;
  for (let i = 0; i < nextDevices.length; i += 1) {
    if (
      prev[i]?.address !== nextDevices[i]?.address ||
      Boolean(prev[i]?.connected) !== Boolean(nextDevices[i]?.connected) ||
      prev[i]?.isConnector !== nextDevices[i]?.isConnector
    ) {
      return true;
    }
  }
  return (
    bluetoothConnectionState.connected !==
    nextDevices.some((device) => device.connected)
  );
};

const emitBluetoothConnectionState = () => {
  bluetoothConnectionSubscribers.forEach((listener) => {
    try {
      listener({ ...bluetoothConnectionState });
    } catch (err) {
      console.error("Bluetooth connection listener error:", err);
    }
  });
};

const updateBluetoothConnectionState = (devices: BluetoothDevice[] = []) => {
  const normalized = normalizeDevicesForState(devices);
  if (!didBluetoothStateChange(normalized)) {
    return;
  }

  bluetoothConnectionState = {
    connected: normalized.some((device) => device.connected),
    devices: normalized,
  };

  emitBluetoothConnectionState();
};

export const getBluetoothConnectionState = () => ({
  ...bluetoothConnectionState,
});

export const isReconnectionExhausted = () => reconnectionExhausted;

export const resetReconnectionExhausted = () => {
  reconnectionExhausted = false;
};

export const getAppReadyState = () => ({
  ready: appReady,
  platform: appReadyPlatform,
  generation: appReadyGeneration,
});

const emitAppReadyState = () => {
  appReadySubscribers.forEach((listener) => {
    try {
      listener({
        ready: appReady,
        platform: appReadyPlatform,
        generation: appReadyGeneration,
      });
    } catch (err) {
      console.error("App ready listener error:", err);
    }
  });
};

export const subscribeAppReadyState = (listener: Listener<AppReadyState>) => {
  if (typeof listener !== "function") {
    return () => {};
  }

  appReadySubscribers.add(listener);
  listener({
    ready: appReady,
    platform: appReadyPlatform,
    generation: appReadyGeneration,
  });

  return () => {
    appReadySubscribers.delete(listener);
  };
};

export const getAppSubscribedState = () => ({ ...appEntitlements });

const setAppEntitlements = (state: SubscribedState) => {
  appEntitlements = state;
  appSubscribedSubscribers.forEach((listener) => {
    try {
      listener(getAppSubscribedState());
    } catch (err) {
      console.error("App subscribed listener error:", err);
    }
  });
};

export const subscribeAppSubscribedState = (
  listener: Listener<SubscribedState>,
) => {
  if (typeof listener !== "function") {
    return () => {};
  }

  appSubscribedSubscribers.add(listener);
  listener(getAppSubscribedState());

  return () => {
    appSubscribedSubscribers.delete(listener);
  };
};

const clearAppSession = (device?: string) => {
  if (
    !appSession ||
    (device && appSession.device && appSession.device !== device)
  )
    return;
  appSession = null;
  lastAppReadyAt = 0;
  appReady = false;
  appReadyPlatform = null;
  setAppEntitlements(NO_COMPANION_ENTITLEMENTS);
  emitAppReadyState();
  setPhoneNetworkStatus("unknown");
};

export const getPhoneSession = () =>
  appSession?.platform === "ios" || appSession?.platform === "android"
    ? appSession
    : null;

export const getSpotifyAuthState = () => spotifyAuthenticated;

const emitSpotifyAuthState = () => {
  spotifyAuthSubscribers.forEach((listener) => {
    try {
      listener(spotifyAuthenticated);
    } catch (err) {
      console.error("Spotify auth listener error:", err);
    }
  });
};

export const subscribeSpotifyAuthState = (listener: Listener<boolean>) => {
  if (typeof listener !== "function") {
    return () => {};
  }

  spotifyAuthSubscribers.add(listener);
  listener(spotifyAuthenticated);

  return () => {
    spotifyAuthSubscribers.delete(listener);
  };
};

export const getSpotifySkippedState = () => spotifySkipped;

const emitSpotifySkippedState = () => {
  spotifySkippedSubscribers.forEach((listener) => {
    try {
      listener(spotifySkipped);
    } catch (err) {
      console.error("Spotify skipped listener error:", err);
    }
  });
};

export const subscribeSpotifySkippedState = (listener: Listener<boolean>) => {
  if (typeof listener !== "function") {
    return () => {};
  }

  spotifySkippedSubscribers.add(listener);
  listener(spotifySkipped);

  return () => {
    spotifySkippedSubscribers.delete(listener);
  };
};

export const normalizePhoneNetworkStatus = (
  status: unknown,
): PhoneNetworkStatus | null => {
  if (typeof status !== "string") return null;

  const normalized = status.trim().toLowerCase();
  return normalized === "connected" || normalized === "disconnected"
    ? normalized
    : null;
};

export const getPhoneNetworkStatus = () => phoneNetworkStatus;

const emitPhoneNetworkStatus = () => {
  phoneNetworkSubscribers.forEach((listener) => {
    try {
      listener(phoneNetworkStatus);
    } catch (err) {
      console.error("Phone network status listener error:", err);
    }
  });
};

const setPhoneNetworkStatus = (status: PhoneNetworkStatus) => {
  if (phoneNetworkStatus === status) return;
  phoneNetworkStatus = status;
  emitPhoneNetworkStatus();
};

export const subscribePhoneNetworkStatus = (
  listener: Listener<PhoneNetworkStatus>,
) => {
  if (typeof listener !== "function") {
    return () => {};
  }

  phoneNetworkSubscribers.add(listener);
  listener(phoneNetworkStatus);

  return () => {
    phoneNetworkSubscribers.delete(listener);
  };
};

export const subscribeBluetoothConnectionState = (
  listener: Listener<BluetoothConnectionSnapshot>,
) => {
  if (typeof listener !== "function") {
    return () => {};
  }

  bluetoothConnectionSubscribers.add(listener);

  listener({ ...bluetoothConnectionState });

  return () => {
    bluetoothConnectionSubscribers.delete(listener);
  };
};

const clearConnectQueue = () => {
  while (connectRequestQueue.length > 0) {
    const pendingRequest = connectRequestQueue.shift();
    pendingRequest?.reject(
      new Error("Connection already established to another device"),
    );
  }
};

const cleanupWsReconnection = () => {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsReconnectAttempts = 0;
  wsReconnectInProgress = false;
};

export const cleanupGlobalWebSocket = () => {
  cleanupWsReconnection();
  clearAppSession();
  clearBtReconnectWatchdog();
  clearBtReconnectSettle();
  resetBtReconnectCycle();
  setPhoneNetworkStatus("unknown");
  if (globalWsRef) {
    globalWsRef.close(1000);
    globalWsRef = null;
  }
  wsInitialized = false;
};

export const getGlobalWebSocket = () => globalWsRef;

export const addGlobalWsListener = (
  id: string,
  handlers: Omit<GlobalWsListener, "id">,
) => {
  const listener: GlobalWsListener = {
    id,
    ...handlers,
  };
  globalWsListeners.push(listener);

  if (!wsInitialized) {
    setupGlobalWebSocket();
    wsInitialized = true;
  }

  return () => {
    globalWsListeners = globalWsListeners.filter((l) => l.id !== id);
  };
};

let retryIsCancelled = false;
let isNetworkPollingActive = false;
let otaApplyTriggered = false;

const queueConnectRequest = async (
  deviceAddress: string,
  options: Record<string, unknown> = {},
) => {
  return new Promise<ConnectFacade>((resolve, reject) => {
    const cachedDevice = findDeviceByAddress(
      getDevicesFromListResponse(lastDevicesListCache?.resp),
      deviceAddress,
    );
    const inferredOptions = getDeviceConnectOptions(cachedDevice);
    const request = {
      deviceAddress,
      options: {
        ...inferredOptions,
        ...options,
      },
      resolve,
      reject,
    };

    connectRequestQueue.push(request);
    processConnectQueue();
  });
};

const processConnectQueue = async () => {
  if (isConnectRequestInProgress || connectRequestQueue.length === 0) {
    return;
  }

  isConnectRequestInProgress = true;
  const request = connectRequestQueue.shift();
  if (!request) {
    isConnectRequestInProgress = false;
    return;
  }

  try {
    let result;
    try {
      const options = request.options || {};
      /** @type {import("@schema/bluetooth").BluetoothDeviceConnectRequest} */
      const connectRequest = {
        address: request.deviceAddress,
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.device_type ? { device_type: options.device_type } : {}),
      };
      result = await sendWsRequest<DeviceConnectResult>(
        "bluetooth.device.connect",
        connectRequest,
      );
    } catch (err) {
      result = { error: getErrorMessage(err) || "Connection failed" };
    }

    let connectionSuccessful = false;
    if (result && result.status === "connected") {
      connectionSuccessful = true;
      while (connectRequestQueue.length > 0) {
        const pendingRequest = connectRequestQueue.shift();
        pendingRequest?.reject(
          new Error("Connection already established to another device"),
        );
      }
    }

    const facade = {
      ok: !result?.error,
      json: async () => ({
        connected: connectionSuccessful,
        ...(result || {}),
      }),
    };
    request.resolve(facade);

    if (!connectionSuccessful && connectRequestQueue.length > 0) {
      setTimeout(processConnectQueue, 100);
    }
  } catch (error) {
    request.reject(error);
    if (connectRequestQueue.length > 0) {
      setTimeout(processConnectQueue, 100);
    }
  } finally {
    isConnectRequestInProgress = false;
  }
};

const readConnectResponseJson = async (
  response: ConnectFacade | null | undefined,
): Promise<DeviceConnectResult> => {
  if (!response) return {};
  try {
    return await response.json();
  } catch (error) {
    console.error("Invalid Bluetooth connection response:", error);
    return {};
  }
};
const isConnectResponseConnected = (value: unknown) => {
  const data = asUnknownRecord(value);
  return data?.connected === true || data?.status === "connected";
};
export const isConnectResponsePending = (value: unknown) => {
  const data = asUnknownRecord(value);
  return (
    data?.status === "waiting_for_ios" ||
    data?.status === "waiting_for_macos_connector" ||
    data?.status === "waiting_for_android"
  );
};

const attemptWsReconnection = () => {
  if (wsReconnectInProgress) {
    return;
  }

  wsReconnectInProgress = true;
  wsReconnectAttempts++;

  const delay = Math.min(
    WS_RECONNECT_BASE_INTERVAL * Math.pow(2, wsReconnectAttempts - 1),
    WS_RECONNECT_MAX_INTERVAL,
  );

  console.log(
    `WebSocket reconnection attempt ${wsReconnectAttempts} (next in ${delay}ms)`,
  );

  wsReconnectTimer = setTimeout(() => {
    wsReconnectInProgress = false;
    setupGlobalWebSocket();
  }, delay);
};

const setupGlobalWebSocket = async () => {
  if (globalWsRef && globalWsRef.readyState === WebSocket.CONNECTING) return;

  try {
    console.log("Connecting to WebSocket...");
    const socket = new WebSocket(`ws://${API_BASE.replace("http://", "")}`);
    globalWsRef = socket;

    socket.onopen = async () => {
      console.log("Connected to WebSocket");
      cleanupWsReconnection();

      bluetoothDiscoveryCoordinator.connected().catch((err) => {
        console.error("Failed to restore Bluetooth discovery state:", err);
      });

      try {
        const messageId = generateUUID();
        const resetBootCounterMessage = {
          type: "request",
          id: messageId,
          method: "reset_boot_counter",
          params: {},
        };
        socket.send(JSON.stringify(resetBootCounterMessage));
      } catch (err) {
        console.error("Failed to send reset_boot_counter request:", err);
      }

      globalWsListeners.forEach(
        (listener) => listener.onOpen && listener.onOpen(socket),
      );
    };

    socket.onclose = (event) => {
      if (globalWsRef && globalWsRef !== socket) return;
      console.log("Disconnected from WebSocket");
      bluetoothDiscoveryCoordinator.disconnected();

      clearAppSession();
      setPhoneNetworkStatus("unknown");

      spotifyAuthenticated = false;
      emitSpotifyAuthState();

      spotifySkipped = false;
      emitSpotifySkippedState();

      globalWsListeners.forEach(
        (listener) => listener.onClose && listener.onClose(),
      );
      globalWsRef = null;

      if (event.code !== 1000 && event.code !== 1001) {
        console.log(
          "WebSocket closed unexpectedly, attempting reconnection...",
        );
        attemptWsReconnection();
      }
    };

    socket.onmessage = (event) => {
      if (socket !== globalWsRef) return;
      try {
        const data = JSON.parse(event.data);

        if (data && data.type === "event" && data.topic === "app.ready") {
          /** @type {AppReadyEvent | undefined} */
          const readyData = data.data;
          const pendingPlatform = readyData?.platform || null;
          const session = {
            platform: pendingPlatform,
            device: activeAddressForPlatform(pendingPlatform),
          };
          if (
            appSession &&
            (appSession.device !== session.device ||
              appSession.platform !== pendingPlatform)
          ) {
            clearAppSession();
          }
          appSession = session;

          setPhoneNetworkStatus("unknown");

          rememberActiveDevicePlatform(pendingPlatform);
          lastAppReadyAt = Date.now();
          completePendingBtReconnectOnAppReady();

          if (pendingPlatform === "ios" && !appLaunchRequested) {
            appLaunchRequested = true;
            /** @type {import("@schema/device").DeviceLaunchAppRequest} */
            const request = {
              bundleId: "com.usenocturne.nocturne",
            };
            sendWsRequest("device.launchApp", request).catch((err) => {
              console.warn("Failed to send device.launchApp:", err);
            });
          }

          const pendingSpotifySkipped = !!firstDefined(
            readyData?.spotifySkipped,
            readyData?.spotify_skipped,
          );
          setAppEntitlements(normalizeAppEntitlementState(readyData));

          if (pendingSpotifySkipped) {
            spotifySkipped = true;
            emitSpotifySkippedState();
          }

          const isCurrent = () =>
            globalWsRef === socket &&
            socket.readyState === WebSocket.OPEN &&
            session === appSession;
          const syncDeviceTime = async () => {
            while (isCurrent()) {
              try {
                /** @type {import("@schema/device").DeviceTimeGetRequest} */
                const request = {};
                await sendWsRequest("device.time.get", request, {
                  timeoutMs: 5000,
                });
                break;
              } catch (err) {
                if (!isCurrent()) return;
                console.error("Failed to sync device time, retrying...", err);
                await new Promise((resolve) =>
                  setTimeout(resolve, DEVICE_TIME_SYNC_RETRY_DELAY_MS),
                );
              }
            }

            if (!isCurrent()) return;
            rememberActiveDevicePlatform(pendingPlatform);
            appReady = true;
            appReadyPlatform = pendingPlatform;
            appReadyGeneration += 1;
            emitAppReadyState();
          };

          syncDeviceTime();
        }

        if (
          data &&
          data.type === "event" &&
          data.topic === "subscription.updated" &&
          appSession
        ) {
          /** @type {SubscriptionUpdatedEvent} */
          const updateData = data.data || {};
          setAppEntitlements(
            mergeAppEntitlementUpdate(appEntitlements, updateData),
          );
        }

        if (
          data &&
          data.type === "event" &&
          (data.topic === "spotify.auth.status" ||
            data.topic === "spotify.auth.completed")
        ) {
          const authData = data.data || {};
          const isAuthenticated =
            authData.authenticated === true ||
            authData.authenticated === 1 ||
            authData.authenticated === "1";
          spotifyAuthenticated = isAuthenticated;
          emitSpotifyAuthState();

          const isSkipped = authData.skipped === true;
          if (spotifySkipped !== isSkipped) {
            spotifySkipped = isSkipped;
            emitSpotifySkippedState();
          }
        }

        if (data && data.type === "event" && data.topic === "network.status") {
          /** @type {NetworkStatusEvent} */
          const statusData = data.data || {};
          const nextPhoneNetworkStatus = normalizePhoneNetworkStatus(
            statusData.status,
          );
          if (nextPhoneNetworkStatus) {
            setPhoneNetworkStatus(nextPhoneNetworkStatus);
          }
          if (nextPhoneNetworkStatus === "disconnected") {
            window.dispatchEvent(new Event("networkBannerShow"));
          } else if (nextPhoneNetworkStatus === "connected") {
            window.dispatchEvent(new Event("networkBannerHide"));
          }
        }

        if (
          data &&
          (data.type === "response" || data.type === "error") &&
          typeof data.id === "string"
        ) {
          const pending = pendingWsRequests.get(data.id);
          if (pending) {
            pendingWsRequests.delete(data.id);
            const result = data.result ?? normalizeLegacyUpdate(data);

            if (pending.method && !data.method) {
              data.method = pending.method;
            }

            if (result && result.authenticated !== undefined) {
              const isAuthenticated =
                result.authenticated === true ||
                result.authenticated === 1 ||
                result.authenticated === "1";
              spotifyAuthenticated = isAuthenticated;
              emitSpotifyAuthState();

              const isSkipped = result.skipped === true;
              if (spotifySkipped !== isSkipped) {
                spotifySkipped = isSkipped;
                emitSpotifySkippedState();
              }
            }

            const requestError = getWsRequestError(data, result);
            if (requestError) {
              pending.reject(new Error(requestError));
            } else {
              pending.resolve(result);
            }
          }
        }
        globalWsListeners.forEach(
          (listener) => listener.onMessage && listener.onMessage(data),
        );
      } catch (err) {
        console.error("WebSocket message error:", err);
      }
    };

    socket.onerror = (err) => {
      console.error("WebSocket error:", err);
      globalWsListeners.forEach(
        (listener) => listener.onError && listener.onError(err),
      );
    };
  } catch (error) {
    console.error("Error setting up WebSocket:", error);
    attemptWsReconnection();
  }
};

function sendWsRequest<T = Record<string, unknown>>(
  method: string,
  params?: object,
  options?: { timeoutMs?: number },
): Promise<T>;
function sendWsRequest(
  method: string,
  params: object = {},
  { timeoutMs = 30000 }: { timeoutMs?: number } = {},
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const start = Date.now();

    const ensureInitialized = () => {
      if (!wsInitialized) {
        try {
          setupGlobalWebSocket();
          wsInitialized = true;
        } catch (err) {
          console.error("Failed to initialize WebSocket:", err);
        }
      }
    };

    const attemptSend = () => {
      const ws = globalWsRef;

      if (!ws) {
        if (Date.now() - start >= timeoutMs) {
          reject(new Error("WebSocket not available"));
          return;
        }
        setTimeout(attemptSend, 100);
        return;
      }

      if (ws.readyState === WebSocket.CONNECTING) {
        if (Date.now() - start >= timeoutMs) {
          reject(new Error("WebSocket connection timeout"));
          return;
        }
        setTimeout(attemptSend, 100);
        return;
      }

      if (
        ws.readyState === WebSocket.CLOSING ||
        ws.readyState === WebSocket.CLOSED
      ) {
        if (Date.now() - start >= timeoutMs) {
          reject(new Error("WebSocket is closed"));
          return;
        }
        attemptWsReconnection();
        setTimeout(attemptSend, 200);
        return;
      }

      const id = generateUUID();
      const payload = { type: "request", id, method, params };
      pendingWsRequests.set(id, { resolve, reject, method });

      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        pendingWsRequests.delete(id);
        reject(err);
        return;
      }

      if (timeoutMs > 0) {
        setTimeout(() => {
          if (pendingWsRequests.has(id)) {
            pendingWsRequests.delete(id);
            reject(new Error("Request timeout"));
          }
        }, timeoutMs);
      }
    };

    ensureInitialized();
    attemptSend();
  });
}

export const sendNocturneWsRequest = <T = Record<string, unknown>>(
  method: string,
  params: object = {},
  options: { timeoutMs?: number } = {},
) => sendWsRequest<T>(method, params, options);

const bluetoothDiscoveryCoordinator = createBluetoothDiscoveryCoordinator(
  async (discoverable) => {
    /** @type {import("@schema/bluetooth").BluetoothDiscoverableRequest} */
    const request = { discoverable };
    const response = await sendWsRequest("bluetooth.discoverable", request, {
      timeoutMs: 5000,
    });
    if (!response || (response.status && response.status !== "requested")) {
      throw new Error(
        `Failed to ${discoverable ? "start" : "stop"} Bluetooth discovery`,
      );
    }
  },
);

export const acquireBluetoothDiscovery = (owner: symbol) =>
  bluetoothDiscoveryCoordinator.acquire(owner);

export const releaseBluetoothDiscovery = (owner: symbol) =>
  bluetoothDiscoveryCoordinator.release(owner);

const requestDevicesListDeduped = async (force = false) => {
  const now = Date.now();
  if (
    !force &&
    lastDevicesListCache &&
    now - lastDevicesListCache.timestamp < DEVICES_LIST_CACHE_TTL_MS
  ) {
    return lastDevicesListCache.resp;
  }
  if (pendingDevicesListWsPromise) return pendingDevicesListWsPromise;
  /** @type {import("@schema/bluetooth").BluetoothDevicesListRequest} */
  const request = {};
  pendingDevicesListWsPromise = sendWsRequest<BluetoothDevicesListResponse>(
    "bluetooth.devices.list",
    request,
  )
    .then((resp) => {
      lastDevicesListCache = { resp, timestamp: Date.now() };
      return resp;
    })
    .catch((err) => {
      throw err;
    })
    .finally(() => {
      pendingDevicesListWsPromise = null;
    });
  return pendingDevicesListWsPromise;
};

const emitBtReconnectState = () => {
  const snapshot = {
    attempts: btReconnectAttempts,
    inProgress: btReconnectInProgress,
    pending: btReconnectPending,
    exhausted: reconnectionExhausted,
  };
  btReconnectSubscribers.forEach((listener) => {
    try {
      listener(snapshot);
    } catch (err) {
      console.error("BT reconnect subscriber error:", err);
    }
  });
};

export const subscribeBtReconnect = (
  listener: Listener<BtReconnectSnapshot>,
) => {
  btReconnectSubscribers.add(listener);
  return () => {
    btReconnectSubscribers.delete(listener);
  };
};

export const getBtReconnectState = () => ({
  attempts: btReconnectAttempts,
  inProgress: btReconnectInProgress,
  pending: btReconnectPending,
  exhausted: reconnectionExhausted,
});

const clearBtReconnectTimer = () => {
  if (btReconnectTimer) {
    clearTimeout(btReconnectTimer);
    btReconnectTimer = null;
  }
};

export const stopBtReconnect = () => {
  btReconnectCancelled = true;
  clearBtReconnectTimer();
  clearBtReconnectSettle();
  resetBtReconnectCycle();
  btReconnectInProgress = false;
  btReconnectPending = false;
  btReconnectAttempts = 0;
  reconnectionExhausted = false;
  emitBtReconnectState();
};

const forgetReconnectTarget = (address: string) => {
  if (localStorage.getItem("lastConnectedBluetoothDevice") !== address) return;
  localStorage.removeItem("lastConnectedBluetoothDevice");
  stopBtReconnect();
  adoptLiveBtSession();
};

export const disconnectBluetoothDevice = async (address: string) => {
  manualDisconnects.add(address);
  clearAppSession(address);
  stopBtReconnect();
  try {
    const response = await sendWsRequest(
      "bluetooth.device.disconnect",
      { address },
      { timeoutMs: 10000 },
    );
    if (response?.status !== "disconnected") {
      throw new Error("Failed to disconnect device");
    }
  } finally {
    btActiveSessions.delete(address);
    forgetReconnectTarget(address);
    manualDisconnects.delete(address);
  }
};

const scheduleBtReconnectRetry = () => {
  btReconnectInProgress = false;
  btReconnectPending = !btReconnectCancelled;
  emitBtReconnectState();
  if (btReconnectCancelled) return;
  const exp = Math.min(
    Math.max(btReconnectAttempts - 1, 0),
    BT_RECONNECT_EXP_CAP,
  );
  const delayTime = Math.min(
    BT_RECONNECT_BASE_INTERVAL * Math.pow(2, exp),
    BT_RECONNECT_MAX_INTERVAL,
  );
  clearBtReconnectTimer();
  btReconnectTimer = setTimeout(() => {
    btReconnectTimer = null;
    attemptBtReconnect();
  }, delayTime);
};

const clearBtReconnectSettle = () => {
  if (btReconnectSettleTimer) {
    clearTimeout(btReconnectSettleTimer);
    btReconnectSettleTimer = null;
  }
  btReconnectSettleDevice = null;
  btReconnectSettleStartedAt = 0;
};

const completeBtReconnectSuccess = () => {
  clearBtReconnectTimer();
  clearBtReconnectSettle();
  resetBtReconnectCycle();
  btReconnectAttempts = 0;
  btReconnectInProgress = false;
  btReconnectCancelled = true;
  btReconnectPending = false;
  retryIsCancelled = true;
  reconnectionExhausted = false;
  emitBtReconnectState();
  window.dispatchEvent(new Event("networkBannerHide"));
  window.dispatchEvent(new Event("networkScreenHide"));
};

export const completePendingBtReconnectOnAppReady = () => {
  if (
    !btReconnectPending &&
    !btReconnectInProgress &&
    !btReconnectTimer &&
    !btReconnectSettleDevice
  ) {
    return false;
  }

  completeBtReconnectSuccess();
  return true;
};

const failBtReconnectSettle = () => {
  clearBtReconnectSettle();
  btReconnectInProgress = false;
  btReconnectCancelled = false;
  retryIsCancelled = true;
  scheduleBtReconnectRetry();
};

const verifyBtReconnectSettled = async (address: string) => {
  if (btReconnectSettleDevice !== address) return;
  if (
    btReconnectSettleStartedAt > 0 &&
    lastAppReadyAt >= btReconnectSettleStartedAt
  ) {
    completeBtReconnectSuccess();
    return;
  }
  try {
    await requestDevicesListDeduped(true);
    if (btReconnectSettleDevice !== address) return;
    failBtReconnectSettle();
  } catch {
    if (btReconnectSettleDevice !== address) return;
    failBtReconnectSettle();
  }
};

const beginBtReconnectSettle = (address: string) => {
  if (!address) return;
  if (btReconnectSettleTimer && btReconnectSettleDevice === address) {
    return;
  }
  clearBtReconnectTimer();
  clearBtReconnectSettle();
  btReconnectSettleDevice = address;
  btReconnectSettleStartedAt = Date.now();
  btReconnectInProgress = true;
  btReconnectCancelled = false;
  btReconnectPending = true;
  emitBtReconnectState();
  btReconnectSettleTimer = setTimeout(() => {
    btReconnectSettleTimer = null;
    verifyBtReconnectSettled(address);
  }, BT_RECONNECT_SETTLE_MS);
};

const clearBtReconnectWatchdog = () => {
  if (btReconnectWatchdogTimer) {
    clearInterval(btReconnectWatchdogTimer);
    btReconnectWatchdogTimer = null;
  }
};

const startBtReconnectWatchdog = () => {
  if (btReconnectWatchdogTimer) return;
  btReconnectWatchdogTimer = setInterval(() => {
    const lastDeviceAddress = localStorage.getItem(
      "lastConnectedBluetoothDevice",
    );
    if (!lastDeviceAddress) return;
    if (!globalWsRef || globalWsRef.readyState !== WebSocket.OPEN) return;
    if (
      btReconnectInProgress ||
      btReconnectTimer ||
      btReconnectSettleDevice ||
      manualDisconnects.size > 0
    ) {
      return;
    }

    if (adoptLiveBtSession() || hasLiveBtSessionEvidence(lastDeviceAddress)) {
      return;
    }
    btReconnectCancelled = false;
    retryIsCancelled = true;
    attemptBtReconnect();
  }, BT_RECONNECT_WATCHDOG_MS);
};

export async function attemptBtReconnect() {
  if (manualDisconnects.size > 0 || btReconnectInProgress || btReconnectTimer) {
    return;
  }

  if (!globalWsRef || globalWsRef.readyState !== WebSocket.OPEN) {
    clearBtReconnectTimer();
    btReconnectPending = true;
    btReconnectTimer = setTimeout(() => {
      btReconnectTimer = null;
      attemptBtReconnect();
    }, BT_RECONNECT_BASE_INTERVAL);
    emitBtReconnectState();
    return;
  }

  const lastDeviceAddress = localStorage.getItem(
    "lastConnectedBluetoothDevice",
  );

  btReconnectCancelled = false;

  try {
    btReconnectInProgress = true;
    emitBtReconnectState();

    let devices: BluetoothDevice[] = [];
    let fetchedDevices = false;
    try {
      const deviceListResp = await requestDevicesListDeduped(true);
      devices = getDevicesFromListResponse(deviceListResp);
      fetchedDevices = true;
    } catch (err) {
      console.warn(
        "Failed to refresh Bluetooth devices before reconnect:",
        err,
      );
    }

    const deviceAddress =
      adoptLiveBtSession() ||
      getNextBtReconnectAddress(devices, lastDeviceAddress) ||
      (!fetchedDevices ? lastDeviceAddress : null);

    if (!deviceAddress) {
      clearBtReconnectTimer();
      resetBtReconnectCycle();
      btReconnectAttempts = 0;
      btReconnectInProgress = false;
      btReconnectPending = false;
      reconnectionExhausted = false;
      emitBtReconnectState();
      window.dispatchEvent(new Event("networkBannerHide"));
      return;
    }

    const rememberedPlatform = getRememberedDevicePlatform(deviceAddress);
    if (!shouldAutomaticallyReconnectPlatform(rememberedPlatform)) {
      clearBtReconnectTimer();
      clearBtReconnectSettle();
      resetBtReconnectCycle();
      btReconnectAttempts = 0;
      btReconnectInProgress = false;
      btReconnectCancelled = true;
      btReconnectPending = false;
      reconnectionExhausted = false;
      emitBtReconnectState();
      return;
    }

    if (hasLiveBtSessionEvidence(deviceAddress)) {
      const connType = btConnectionTypeByDevice.get(deviceAddress);
      if (connType === "iap2") {
        completeBtReconnectSuccess();
      } else {
        beginBtReconnectSettle(deviceAddress);
      }
      return;
    }

    if (btReconnectCancelled) {
      btReconnectInProgress = false;
      btReconnectPending = false;
      emitBtReconnectState();
      return;
    }

    btReconnectPending = true;
    btReconnectAttempts++;
    emitBtReconnectState();

    if (btReconnectAttempts >= 10 && !reconnectionExhausted) {
      reconnectionExhausted = true;
      emitBtReconnectState();
      window.dispatchEvent(new Event("networkScreenShow"));
    }

    const device = findDeviceByAddress(devices, deviceAddress);
    const response = await queueConnectRequest(
      deviceAddress,
      getDeviceConnectOptions(device),
    );

    if (btReconnectCancelled) {
      btReconnectInProgress = false;
      btReconnectPending = false;
      emitBtReconnectState();
      return;
    }

    if (response && response.ok) {
      const data = await readConnectResponseJson(response);
      if (isConnectResponseConnected(data)) {
        localStorage.setItem("lastConnectedBluetoothDevice", deviceAddress);
        btActiveSessions.add(deviceAddress);
        const connType = btConnectionTypeByDevice.get(deviceAddress);
        if (connType === "iap2") {
          completeBtReconnectSuccess();
        } else {
          beginBtReconnectSettle(deviceAddress);
        }
        return;
      }

      if (isConnectResponsePending(data)) {
        beginBtReconnectSettle(deviceAddress);
        return;
      }
    }

    scheduleBtReconnectRetry();
  } catch (error) {
    console.error("BT reconnect attempt failed:", error);
    if (btReconnectCancelled) {
      btReconnectInProgress = false;
      btReconnectPending = false;
      emitBtReconnectState();
      return;
    }
    btReconnectAttempts++;
    emitBtReconnectState();
    if (btReconnectAttempts >= 10 && !reconnectionExhausted) {
      reconnectionExhausted = true;
      emitBtReconnectState();
      window.dispatchEvent(new Event("networkScreenShow"));
    }
    scheduleBtReconnectRetry();
  }
}

const handleBluetoothSingletonMessage = (data: WsMessage) => {
  if (data?.type !== "event") return;

  if (data.topic === "bluetooth.device") {
    /** @type {import("@schema/bluetooth").BluetoothDeviceEvent} */
    const ev = asUnknownRecord(data.data) || {};
    if (ev.event === "disconnected" && typeof ev.device === "string") {
      clearAppSession(ev.device);
      btActiveSessions.delete(ev.device);
      if (ev.device === localStorage.getItem("lastConnectedBluetoothDevice")) {
        lastBtSessionClosedAt = Date.now();
        if (btActiveSessions.size === 0) lastBtLinkDownAt = Date.now();
      }
    }
    return;
  }

  if (data.topic !== "bluetooth.connection") return;
  /** @type {import("@schema/bluetooth").BluetoothConnectionEvent} */
  const ev = asUnknownRecord(data.data) || {};

  if (typeof ev.device !== "string") return;
  if (ev.event === "connection_established") {
    if (appSession && appSession.device !== ev.device) clearAppSession();
    const connType =
      typeof ev.connection_type === "string" ? ev.connection_type : "unknown";
    btConnectionTypeByDevice.set(
      ev.device,
      connType === "generic" ? "spp" : connType,
    );
    if (lastBtLinkDownAt > 0) {
      if (Date.now() - lastBtLinkDownAt >= APP_RELAUNCH_NEW_DRIVE_GAP_MS) {
        appLaunchRequested = false;
      }
      lastBtLinkDownAt = 0;
    }
    btActiveSessions.add(ev.device);
    localStorage.setItem("lastConnectedBluetoothDevice", ev.device);
    if (connType === "iap2") {
      completeBtReconnectSuccess();
    } else {
      beginBtReconnectSettle(ev.device);
    }
  } else if (ev.event === "connection_closed") {
    clearAppSession(ev.device);
    btActiveSessions.delete(ev.device);
    lastBtSessionClosedAt = Date.now();
    const lastDeviceAddress = localStorage.getItem(
      "lastConnectedBluetoothDevice",
    );
    if (!lastDeviceAddress || ev.device !== lastDeviceAddress) {
      return;
    }
    if (ev.initiated_by === "user" || manualDisconnects.has(ev.device)) {
      forgetReconnectTarget(ev.device);
      return;
    }
    if (adoptLiveBtSession()) {
      completeBtReconnectSuccess();
      return;
    }
    lastBtLinkDownAt = Date.now();
    const reconnectWasActive =
      btReconnectInProgress || btReconnectTimer || btReconnectSettleDevice;
    if (btReconnectSettleDevice === ev.device) {
      clearBtReconnectSettle();
    }
    if (reconnectWasActive) {
      btReconnectInProgress = false;
      btReconnectCancelled = false;
      if (!btReconnectTimer) {
        scheduleBtReconnectRetry();
      } else {
        btReconnectPending = true;
        emitBtReconnectState();
      }
      return;
    }
    clearBtReconnectTimer();
    resetBtReconnectCycle();
    btReconnectAttempts = 0;
    btReconnectInProgress = false;
    btReconnectCancelled = false;
    btReconnectPending = true;
    reconnectionExhausted = false;
    emitBtReconnectState();
    btReconnectTimer = setTimeout(() => {
      btReconnectTimer = null;
      attemptBtReconnect();
    }, BT_RECONNECT_INITIAL_DELAY);
  }
};

export const scheduleInitialBtReconnect = (
  lastDeviceAddress: string | null,
) => {
  if (!lastDeviceAddress) {
    stopBtReconnect();
    return;
  }
  clearBtReconnectTimer();
  resetBtReconnectCycle();
  btReconnectAttempts = 0;
  btReconnectInProgress = false;
  btReconnectCancelled = false;
  btReconnectPending = true;
  emitBtReconnectState();
  btReconnectTimer = setTimeout(() => {
    btReconnectTimer = null;
    attemptBtReconnect();
  }, BT_RECONNECT_INITIAL_DELAY);
};

export const markBtReconnectSocketClosed = (
  lastDeviceAddress: string | null,
) => {
  if (!lastDeviceAddress) {
    stopBtReconnect();
    return;
  }
  btReconnectPending = true;
  emitBtReconnectState();
};

const handleBluetoothSingletonOpen = () => {
  btActiveSessions.clear();
  lastBtSessionClosedAt = Date.now();
  startBtReconnectWatchdog();
  scheduleInitialBtReconnect(
    localStorage.getItem("lastConnectedBluetoothDevice"),
  );
};

const handleBluetoothSingletonClose = () => {
  markBtReconnectSocketClosed(
    localStorage.getItem("lastConnectedBluetoothDevice"),
  );
};

globalWsListeners.push({
  id: "bt-singleton-reconnect",
  onMessage: handleBluetoothSingletonMessage,
  onOpen: handleBluetoothSingletonOpen,
  onClose: handleBluetoothSingletonClose,
});

export const useNocturned = () => {
  const [wsConnected, setWsConnected] = useState(false);
  const listenerIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!wsInitialized) {
      setupGlobalWebSocket();
      wsInitialized = true;
    }

    const listenerId = createWsListenerId("nocturned");
    listenerIdRef.current = listenerId;

    globalWsListeners.push({
      id: listenerId,
      onOpen: () => {
        setWsConnected(true);
      },
      onClose: () => {
        setWsConnected(false);
      },
      onError: () => {
        setWsConnected(false);
      },
    });

    if (globalWsRef && globalWsRef.readyState === WebSocket.OPEN) {
      setWsConnected(true);
    }

    return () => {
      globalWsListeners = globalWsListeners.filter(
        (listener) => listener.id !== listenerId,
      );

      if (globalWsListeners.length === 0) {
        cleanupGlobalWebSocket();
      }
    };
  }, []);

  const apiRequest = useCallback(
    async (
      endpoint: string,
      method = "GET",
      body: unknown = null,
    ): Promise<unknown> => {
      const url = `${API_BASE}${endpoint.startsWith("/") ? endpoint : "/" + endpoint}`;

      try {
        const headers: Record<string, string> = {};
        const options: RequestInit = { method, headers };

        if (body) {
          headers["Content-Type"] = "application/json";
          options.body = JSON.stringify(body);
        }

        const response = await fetch(url, options);

        if (!response.ok) {
          const errorData = asUnknownRecord(
            await response.json().catch(() => null),
          );
          throw new Error(
            typeof errorData?.error === "string"
              ? errorData.error
              : `Request failed: ${response.status}`,
          );
        }

        return await response.json();
      } catch (error) {
        console.error(`API request failed: ${url}`, error);
        throw error;
      }
    },
    [],
  );

  const addMessageListener = useCallback(
    (id: string, messageHandler: (message: WsMessage) => void) => {
      const listenerId = createWsListenerId(id);

      globalWsListeners.push({
        id: listenerId,
        onMessage: messageHandler,
      });

      return listenerId;
    },
    [],
  );

  const removeMessageListener = useCallback((listenerId: string) => {
    globalWsListeners = globalWsListeners.filter(
      (listener) => listener.id !== listenerId,
    );
  }, []);

  return {
    wsConnected,
    apiRequest,
    addMessageListener,
    removeMessageListener,
  };
};

export const useNocturneInfo = () => {
  const [version, setVersion] = useState<string | null>(null);
  const [imageVersion, setImageVersion] = useState<string | null>(null);
  const [bandaidVersion, setBandaidVersion] = useState<string | null>(null);
  const [imageRestartPending, setImageRestartPending] = useState<
    boolean | null
  >(null);
  const [componentActivationPending, setComponentActivationPending] = useState<
    boolean | null
  >(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchInfo = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);

      /** @type {import("@schema/device").DeviceVersionRequest} */
      const request = {};
      const data = await sendWsRequest("device.version", request);

      const normalized = normalizeDeviceVersionResponse(data);
      setVersion(normalized.shortVersion ?? normalized.version);
      setImageVersion(normalized.imageVersion);
      setBandaidVersion(normalized.bandaidVersion);
      setImageRestartPending(normalized.imageRestartPending);
      setComponentActivationPending(normalized.componentActivationPending);
    } catch (err) {
      console.error("Failed to fetch info from nocturned:", err);
      setError(getErrorMessage(err));
      setVersion(null);
      setImageVersion(null);
      setBandaidVersion(null);
      setImageRestartPending(null);
      setComponentActivationPending(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchInfo();
  }, [fetchInfo]);

  return {
    version,
    imageVersion,
    bandaidVersion,
    imageRestartPending,
    componentActivationPending,
    isLoading,
    error,
    refetch: fetchInfo,
  };
};

export const useDeviceInfo = () => {
  const [deviceInfo, setDeviceInfo] = useState<NocturneDeviceInfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchDeviceInfo = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);

      /** @type {import("@schema/device").DeviceInfoRequest} */
      const request = {};
      const data = await sendWsRequest("device.info", request);

      if (data) {
        setDeviceInfo(normalizeDeviceInfoResponse(data));
      } else {
        setDeviceInfo(null);
      }
    } catch (err) {
      console.error("Failed to fetch device info from nocturned:", err);
      setError(getErrorMessage(err));
      setDeviceInfo(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchDeviceInfo();
  }, [fetchDeviceInfo]);

  return {
    deviceInfo,
    isLoading,
    error,
    refetch: fetchDeviceInfo,
  };
};

const normalizeLegacyUpdate = (value: unknown) => {
  const data = asUnknownRecord(value) ?? {};
  const text = (value: unknown) =>
    typeof value === "string" ? value : undefined;
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    ...data,
    type: text(data.type),
    status: text(data.status),
    current: text(data.current),
    ota: text(data.ota),
    success: data.success === true,
    message: text(data.message),
    error: text(data.error),
    stage: text(data.stage),
    bytes_complete: number(data.bytes_complete),
    bytes_total: number(data.bytes_total),
    speed: number(data.speed),
    percent: number(data.percent),
  };
};

export const useSystemUpdate = () => {
  const { wsConnected, apiRequest, addMessageListener, removeMessageListener } =
    useNocturned();

  const [updateStatus, setUpdateStatus] = useState({
    inProgress: false,
    stage: "",
    error: "",
  });
  const [progress, setProgress] = useState({
    bytesComplete: 0,
    bytesTotal: 0,
    speed: 0,
    percent: 0,
  });
  const [isUpdating, setIsUpdating] = useState(false);
  const [isError, setIsError] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [isApplyComplete, setIsApplyComplete] = useState(false);
  const listenerIdRef = useRef<string | null>(null);
  const lastSuccessfulStageRef = useRef<string | null>(null);
  const postCommandsRef = useRef<string[]>([]);

  const execCommands = useCallback(
    async (commands: string[]) => {
      if (!commands || commands.length === 0) return;
      try {
        await apiRequest("/device/exec", "POST", { commands });
      } catch (err) {
        console.error("Command execution failed:", err);
      }
    },
    [apiRequest],
  );

  const startUpdate = useCallback(
    async (
      currentVersion: string,
      targetVersion: string,
      commands: { pre?: string[]; post?: string[] } = {},
    ) => {
      try {
        const pre = commands.pre || [];
        const post = commands.post || [];
        if (pre.length) {
          await execCommands(pre);
        }

        otaApplyTriggered = false;

        setIsUpdating(true);
        setIsError(false);
        setErrorMessage("");
        setIsApplyComplete(false);

        setProgress({
          bytesComplete: 0,
          bytesTotal: 0,
          speed: 0,
          percent: 0,
        });

        setUpdateStatus({
          inProgress: true,
          stage: "downloading",
          error: "",
        });

        const currentVersionWithPrefix = currentVersion?.startsWith("v")
          ? currentVersion
          : `v${currentVersion}`;
        const targetVersionWithPrefix = targetVersion?.startsWith("v")
          ? targetVersion
          : `v${targetVersion}`;

        const data = await sendWsRequest(
          "device.ota.download",
          {
            currentVersion: currentVersionWithPrefix,
            targetVersion: targetVersionWithPrefix,
          },
          { timeoutMs: 0 },
        );

        postCommandsRef.current = post;

        return data;
      } catch (error) {
        console.error("Error starting update:", error);
        setIsUpdating(false);
        setIsError(true);
        setErrorMessage(`Failed to start update: ${getErrorMessage(error)}`);
        return null;
      }
    },
    [execCommands],
  );

  const handleWsMessage = useCallback(
    async (message: WsMessage) => {
      const data = {
        ...message,
        result:
          message.result == null ? null : normalizeLegacyUpdate(message.result),
        data: normalizeLegacyUpdate(message.data),
        payload: message.payload
          ? normalizeLegacyUpdate(message.payload)
          : null,
      };
      if (
        data.type === "response" &&
        (data.method === "device.ota.apply" ||
          (otaApplyTriggered &&
            data.result &&
            (data.result.current !== undefined ||
              data.result.ota !== undefined)))
      ) {
        const result = data.result ?? normalizeLegacyUpdate(data);

        if (
          result &&
          result.current === "in_progress" &&
          result.ota === "started"
        ) {
          setUpdateStatus((prev) => ({
            ...prev,
            stage: "installing",
            inProgress: true,
          }));
          return;
        }

        if (
          result &&
          (result.success ||
            (result.current === "finished" && result.ota === "complete"))
        ) {
          setUpdateStatus((prev) => ({
            ...prev,
            inProgress: false,
            stage: "complete",
          }));
          setIsUpdating(false);
          setIsApplyComplete(true);
          otaApplyTriggered = false;

          if (postCommandsRef.current && postCommandsRef.current.length) {
            execCommands(postCommandsRef.current);
            postCommandsRef.current = [];
          }
        } else if (
          result &&
          result.current === "finished" &&
          result.ota === "failed"
        ) {
          const message =
            result?.message || result?.error || "Update apply failed";
          setIsError(true);
          setErrorMessage(`Failed to apply update: ${message}`);
          setIsUpdating(false);
          setUpdateStatus((prev) => ({
            ...prev,
            inProgress: false,
            error: message,
          }));
          setIsApplyComplete(false);
          otaApplyTriggered = false;
        } else if (!result || (!result.success && !result.current)) {
          const message =
            result?.message || result?.error || "Update apply failed";
          setIsError(true);
          setErrorMessage(`Failed to apply update: ${message}`);
          setIsUpdating(false);
          setUpdateStatus((prev) => ({
            ...prev,
            inProgress: false,
            error: message,
          }));
          setIsApplyComplete(false);
          otaApplyTriggered = false;
        }

        return;
      }

      if (data.type === "event" && data.topic === "device.ota.complete") {
        const eventData = data.data || {};

        if (eventData.status !== "complete") {
          console.error("OTA download failed with status:", eventData.status);
          setIsError(true);
          setErrorMessage("Download failed");
          setIsUpdating(false);
          setUpdateStatus((prev) => ({
            ...prev,
            inProgress: false,
            error: "Download failed",
          }));
          setIsApplyComplete(false);
          return;
        }

        if (otaApplyTriggered) {
          return;
        }

        otaApplyTriggered = true;

        setUpdateStatus((prev) => ({
          ...prev,
          stage: "installing",
          inProgress: true,
        }));

        try {
          await sendWsRequest("device.ota.apply", {}, { timeoutMs: 0 });
        } catch (error) {
          console.error("Failed to apply OTA update:", error);
          setIsError(true);
          setErrorMessage(`Failed to apply update: ${getErrorMessage(error)}`);
          setIsUpdating(false);
          setUpdateStatus((prev) => ({
            ...prev,
            inProgress: false,
            error: getErrorMessage(error),
          }));
          setIsApplyComplete(false);
          otaApplyTriggered = false;
        }
      } else if (data.type === "event" && data.topic === "device.ota.status") {
        window.dispatchEvent(
          new CustomEvent("nocturne-ws-message", {
            detail: {
              topic: "device.ota.status",
              data: data.data,
            },
          }),
        );
      } else if (data.type === "update_progress" && data.payload) {
        const payload = data.payload;

        if (payload.type === "progress") {
          setIsUpdating(true);
          setProgress({
            bytesComplete: payload.bytes_complete,
            bytesTotal: payload.bytes_total,
            speed: payload.speed,
            percent: payload.percent,
          });

          if (payload.stage) {
            lastSuccessfulStageRef.current = payload.stage;
            setUpdateStatus((prev) => ({
              ...prev,
              stage: payload.stage ?? "",
              inProgress: true,
            }));
          }
        }
      } else if (data.type === "update_completion" && data.payload) {
        const payload = data.payload;

        if (payload.type === "completion") {
          if (payload.success) {
            setUpdateStatus((prev) => ({
              ...prev,
              inProgress: false,
              stage: "complete",
            }));
            setIsUpdating(false);
            setIsApplyComplete(true);
            if (postCommandsRef.current && postCommandsRef.current.length) {
              execCommands(postCommandsRef.current);
              postCommandsRef.current = [];
            }
          } else {
            setIsError(true);
            setErrorMessage(payload.error || "Update failed");
            setIsUpdating(false);
            setUpdateStatus((prev) => ({
              ...prev,
              inProgress: false,
              error: payload.error || "Update failed",
            }));
            setIsApplyComplete(false);
          }
        }
      }
    },
    [execCommands],
  );

  useEffect(() => {
    const listenerId = addMessageListener("system-update", handleWsMessage);
    listenerIdRef.current = listenerId;

    return () => {
      if (listenerIdRef.current) {
        removeMessageListener(listenerIdRef.current);
      }
    };
  }, [addMessageListener, removeMessageListener, handleWsMessage]);

  return {
    updateStatus,
    progress,
    isUpdating,
    isError,
    errorMessage,
    wsConnected,
    startUpdate,
    isApplyComplete,
  };
};

// Protocol-v2 auto-update now lives in `OTAContext` (`OTAProvider`), which owns
// both the scheduled background check and the silent auto-install so the check
// (`ota.request_check`) and install (`ota.request_install`) stay one concern.

export const useBluetooth = () => {
  const { wsConnected, apiRequest, addMessageListener, removeMessageListener } =
    useNocturned();

  const [pairingRequest, setPairingRequest] = useState<PairingRequest | null>(
    null,
  );
  const pendingPairingClears = useRef<BluetoothPairingUiUpdate[] | null>(null);
  const [connectedDevices, setConnectedDevices] = useState<
    BluetoothDevice[] | null
  >(null);
  const [activeSessionDevices, setActiveSessionDevices] = useState<
    BluetoothDevice[]
  >([]);
  const [hasFetchedInitialDevices, setHasFetchedInitialDevices] =
    useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [lastConnectedDevice, setLastConnectedDevice] =
    useState<BluetoothDevice | null>(null);
  const [devices, setDevices] = useState<BluetoothDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(
    () => getBtReconnectState().attempts,
  );
  const [isReconnectPending, setIsReconnectPending] = useState(
    () => getBtReconnectState().pending,
  );

  const networkPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const listenerIdRef = useRef<string | null>(null);
  const discoveryOwner = useRef(Symbol("bluetooth-discovery"));
  const retryDeviceAddressRef = useRef<string | null>(null);

  useEffect(() => {
    if (connectedDevices !== null)
      updateBluetoothConnectionState(connectedDevices);
  }, [connectedDevices]);

  useEffect(() => {
    if (!wsConnected) {
      setActiveSessionDevices([]);
    }
  }, [wsConnected]);

  useEffect(() => {
    const state = getBtReconnectState();
    setReconnectAttempt(state.attempts);
    setIsReconnectPending(state.pending);
    const unsubscribe = subscribeBtReconnect((snapshot) => {
      setReconnectAttempt(snapshot.attempts);
      setIsReconnectPending(snapshot.pending);
    });
    return unsubscribe;
  }, []);

  const stopNetworkPolling = useCallback(() => {
    isNetworkPollingActive = false;

    if (networkPollRef.current) {
      clearInterval(networkPollRef.current ?? undefined);
      networkPollRef.current = null;
    }
  }, []);

  const stopRetrying = useCallback(() => {
    retryIsCancelled = true;

    if (retryTimeoutRef.current) {
      clearTimeout(retryTimeoutRef.current);
      retryTimeoutRef.current = null;
    }

    retryDeviceAddressRef.current = null;
  }, []);

  const cleanup = useCallback(() => {
    stopNetworkPolling();
    stopRetrying();
  }, [stopNetworkPolling, stopRetrying]);

  const fetchDevices = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const resp = await requestDevicesListDeduped(force);
      const list = getDevicesFromListResponse(resp);
      setDevices(list);

      const connectedList = list.filter((device) => device?.connected);
      setConnectedDevices(connectedList);
      if (connectedList.length > 0) {
        setLastConnectedDevice((prev) => {
          if (prev && connectedList.some((d) => d.address === prev.address)) {
            return prev;
          }
          return connectedList[0] || prev;
        });
      }
      setHasFetchedInitialDevices(true);
      return list;
    } catch (err) {
      setError(getErrorMessage(err));
      setHasFetchedInitialDevices(true);
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchDevices(true);
  }, [fetchDevices]);

  const startNetworkPolling = useCallback(async (deviceAddress: string) => {
    if (!deviceAddress) return;

    let isPolling = true;

    const attemptNetworkConnection = async () => {
      if (!isPolling) return false;

      try {
        const response = await queueConnectRequest(deviceAddress);

        if (response.ok) {
          const data = await readConnectResponseJson(response);

          if (!isConnectResponseConnected(data)) {
            if (data.status === "waiting_for_android") {
              console.log(
                "Android wake pending, continuing reconnect attempts",
              );
            }
            return false;
          }

          console.log("Network connection established successfully");

          isPolling = false;
          clearInterval(networkPollRef.current ?? undefined);
          networkPollRef.current = null;
          isNetworkPollingActive = false;
          return true;
        }
      } catch {
        if (isPolling) {
          console.log("Network connection attempt failed, retrying...");
        }
      }
      return false;
    };

    networkPollRef.current = setInterval(async () => {
      if (!isPolling) {
        clearInterval(networkPollRef.current ?? undefined);
        networkPollRef.current = null;
        return;
      }
      const success = await attemptNetworkConnection();
      if (success) {
        isPolling = false;
      }
    }, 5000);

    const success = await attemptNetworkConnection();
    if (success) {
      isPolling = false;
      clearInterval(networkPollRef.current ?? undefined);
      networkPollRef.current = null;
    }
  }, []);

  const connectDeviceNoRetry = useCallback(
    async (deviceAddress: string) => {
      try {
        setLoading(true);
        stopRetrying();
        retryIsCancelled = true;
        reconnectionExhausted = false;
        retryDeviceAddressRef.current = null;

        const response = await queueConnectRequest(deviceAddress);

        if (!response.ok) {
          const errorData = await readConnectResponseJson(response);
          setError(errorData.error || "Failed to connect device");
          return false;
        }

        localStorage.setItem("lastConnectedBluetoothDevice", deviceAddress);
        await fetchDevices(true);
        window.dispatchEvent(new Event("networkBannerHide"));
        window.dispatchEvent(new Event("networkScreenHide"));
        reconnectionExhausted = false;
        return true;
      } catch (err) {
        setError(getErrorMessage(err));
        return false;
      } finally {
        setLoading(false);
      }
    },
    [fetchDevices, stopRetrying],
  );

  const connectDevice = useCallback(
    async (deviceAddress: string) => {
      try {
        setLoading(true);
        stopRetrying();
        retryIsCancelled = false;
        reconnectionExhausted = false;
        retryDeviceAddressRef.current = deviceAddress;

        const response = await queueConnectRequest(deviceAddress);

        if (!response.ok) {
          const errorData = await readConnectResponseJson(response);

          if (
            errorData.error === "Failed to connect to device: exit status 4"
          ) {
            const retryConnection = () => {
              if (retryIsCancelled) return;

              queueConnectRequest(deviceAddress)
                .then((retryResponse) => {
                  if (retryIsCancelled) return;

                  if (retryResponse.ok) {
                    localStorage.setItem(
                      "lastConnectedBluetoothDevice",
                      deviceAddress,
                    );
                    fetchDevices(true);
                    retryIsCancelled = true;
                    reconnectionExhausted = false;
                    window.dispatchEvent(new Event("networkBannerHide"));
                    window.dispatchEvent(new Event("networkScreenHide"));
                  } else {
                    if (!retryIsCancelled) {
                      window.dispatchEvent(new Event("networkBannerShow"));
                      const newTimeout = setTimeout(retryConnection, 5000);
                      retryTimeoutRef.current = newTimeout;
                    }
                  }
                })
                .catch(() => {
                  if (!retryIsCancelled) {
                    window.dispatchEvent(new Event("networkBannerShow"));
                    const newTimeout = setTimeout(retryConnection, 5000);
                    retryTimeoutRef.current = newTimeout;
                  }
                });
            };

            window.dispatchEvent(new Event("networkBannerShow"));
            const timeout = setTimeout(retryConnection, 5000);
            retryTimeoutRef.current = timeout;

            return false;
          }
          window.dispatchEvent(new Event("networkBannerShow"));
          throw new Error(errorData.error || "Failed to connect device");
        }

        localStorage.setItem("lastConnectedBluetoothDevice", deviceAddress);
        await fetchDevices(true);
        window.dispatchEvent(new Event("networkBannerHide"));
        window.dispatchEvent(new Event("networkScreenHide"));
        return true;
      } catch (err) {
        window.dispatchEvent(new Event("networkBannerShow"));
        setError(getErrorMessage(err));
        return false;
      } finally {
        setLoading(false);
      }
    },
    [fetchDevices, stopRetrying],
  );

  const disconnectDevice = useCallback(
    async (address: string) => {
      try {
        stopNetworkPolling();
        stopRetrying();
        retryIsCancelled = true;
        isNetworkPollingActive = false;
        await disconnectBluetoothDevice(address);
        await fetchDevices(true);
        return true;
      } catch (error) {
        console.error("Error disconnecting:", error);
        return false;
      }
    },
    [fetchDevices, stopNetworkPolling, stopRetrying],
  );

  const forgetDevice = useCallback(
    async (deviceAddress: string) => {
      try {
        setLoading(true);
        stopNetworkPolling();
        stopRetrying();
        retryDeviceAddressRef.current = null;

        /** @type {import("@schema/bluetooth").BluetoothDeviceUnpairRequest} */
        const request = {
          address: deviceAddress,
        };
        const resp = await sendWsRequest("bluetooth.device.unpair", request);
        if (!resp || resp.error) {
          throw new Error(
            getErrorMessage(resp?.error) || "Failed to remove device",
          );
        }

        if (
          localStorage.getItem("lastConnectedBluetoothDevice") === deviceAddress
        ) {
          stopBtReconnect();
          localStorage.removeItem("lastConnectedBluetoothDevice");
        }

        await fetchDevices(true);
        return true;
      } catch (err) {
        setError(getErrorMessage(err));
        return false;
      } finally {
        setLoading(false);
      }
    },
    [fetchDevices, stopNetworkPolling, stopRetrying],
  );

  const handleWsMessage = useCallback(
    (data: WsMessage) => {
      if (data?.type === "event") {
        const topic = data.topic;
        const ev = asUnknownRecord(data.data) || {};
        const pairingUiUpdate = getBluetoothPairingUiUpdate(topic, ev);

        if (pairingUiUpdate) {
          if (pairingUiUpdate.action === "show") {
            pendingPairingClears.current = null;
          } else {
            pendingPairingClears.current?.push(pairingUiUpdate);
          }
          setPairingRequest((current) =>
            applyBluetoothPairingUiUpdate(current, pairingUiUpdate),
          );
        }

        if (topic === "bluetooth.agent") {
          return;
        } else if (topic === "bluetooth.pairing") {
          return;
        } else if (topic === "bluetooth.connection") {
          /** @type {import("@schema/bluetooth").BluetoothConnectionEvent} */
          const connectionEvent = ev;
          if (typeof connectionEvent.device !== "string") return;
          if (connectionEvent.event === "connection_established") {
            const address = connectionEvent.device;
            setIsConnecting(false);

            setConnectedDevices((prev) => {
              if (prev?.some((d) => d.address === address)) {
                return prev;
              }
              return [...(prev ?? []), { address, connected: true }];
            });
            setActiveSessionDevices((prev) => {
              const exists = (prev || []).some((d) => d.address === address);
              if (exists) {
                return prev;
              }
              return [...prev, { address, connected: true }];
            });
            setLastConnectedDevice(
              (prev) => prev || { address, connected: true },
            );
            setDevices((prev) => {
              const idx = (prev || []).findIndex((d) => d.address === address);
              if (idx === -1) {
                return [...prev, { address, connected: true }];
              }
              const next = [...prev];
              next[idx] = { ...next[idx], connected: true };
              return next;
            });

            window.dispatchEvent(new Event("networkBannerHide"));
            window.dispatchEvent(new Event("networkScreenHide"));
          } else if (connectionEvent.event === "connection_closed") {
            const address = connectionEvent.device;
            setConnectedDevices((prev) =>
              (prev || []).filter((d) => d.address !== address),
            );
            setActiveSessionDevices((prev) =>
              (prev || []).filter((d) => d.address !== address),
            );
            let wasLastConnectedDevice = false;
            setLastConnectedDevice((prev) => {
              if (prev?.address === address) {
                wasLastConnectedDevice = true;
                return null;
              }
              return prev;
            });
            if (wasLastConnectedDevice) {
              stopNetworkPolling();
              stopRetrying();
            }
          } else if (connectionEvent.event === "connection_failed") {
            window.dispatchEvent(new Event("networkBannerShow"));
          }
        }
        return;
      }
    },
    [stopNetworkPolling, startNetworkPolling, stopRetrying, fetchDevices],
  );

  const startDiscovery = useCallback(async () => {
    try {
      await acquireBluetoothDiscovery(discoveryOwner.current);
      return true;
    } catch (err) {
      console.error("Error starting discovery:", err);
      return false;
    }
  }, []);

  const stopDiscovery = useCallback(async () => {
    try {
      await releaseBluetoothDiscovery(discoveryOwner.current);
    } catch (err) {
      console.error("Failed to stop discovery:", err);
    }
  }, []);

  const setDiscoverable = useCallback(
    async (enabled: boolean) => {
      return enabled ? startDiscovery() : stopDiscovery();
    },
    [startDiscovery, stopDiscovery],
  );

  const acceptPairing = useCallback(async () => {
    if (!pairingRequest) return;

    try {
      setIsConnecting(true);
      setPairingRequest(null);
    } catch (error) {
      console.error("Error accepting pair:", error);
      setPairingRequest(null);
    } finally {
      setIsConnecting(false);
    }
  }, [pairingRequest]);

  const denyPairing = useCallback(async () => {
    if (!pairingRequest) return;

    try {
      setPairingRequest(null);
    } catch (error) {
      console.error("Error denying pair:", error);
      setPairingRequest(null);
    }
  }, [pairingRequest]);

  const enableNetworking = useCallback(async () => {
    if (!lastConnectedDevice?.address) return;
    startNetworkPolling(lastConnectedDevice.address);
  }, [lastConnectedDevice, startNetworkPolling]);

  useEffect(() => {
    const listenerId = addMessageListener("bluetooth", handleWsMessage);
    listenerIdRef.current = listenerId;

    return () => {
      if (listenerIdRef.current) {
        removeMessageListener(listenerIdRef.current);
      }
      cleanup();
    };
  }, [addMessageListener, removeMessageListener, handleWsMessage, cleanup]);

  useEffect(() => {
    if (!wsConnected) {
      setPairingRequest(null);
      return;
    }
    const clears: BluetoothPairingUiUpdate[] = [];
    pendingPairingClears.current = clears;
    sendNocturneWsRequest<{ request?: unknown }>("bluetooth.pairing.pending")
      .then((response) => {
        if (pendingPairingClears.current !== clears) return;
        const update = getBluetoothPairingUiUpdate(
          "bluetooth.agent",
          response?.request,
        );
        if (update?.action === "show") {
          setPairingRequest(
            clears.reduce<PairingRequest | null>(
              applyBluetoothPairingUiUpdate,
              update.request,
            ),
          );
        }
      })
      .catch((error) => {
        console.warn("Could not restore pending Bluetooth pairing:", error);
      })
      .finally(() => {
        if (pendingPairingClears.current === clears)
          pendingPairingClears.current = null;
      });
    return () => {
      pendingPairingClears.current = null;
    };
  }, [wsConnected]);

  return {
    devices,
    loading,
    error,
    fetchDevices,
    pairingRequest,
    connectedDevices: connectedDevices ?? [],
    activeSessionDevices,
    isConnecting,
    lastConnectedDevice,
    acceptPairing,
    denyPairing,
    startDiscovery,
    stopDiscovery,
    setDiscoverable,
    connectDevice,
    connectDeviceNoRetry,
    disconnectDevice,
    forgetDevice,
    enableNetworking,
    wsConnected,
    stopRetrying,
    reconnectAttempt,
    isReconnectPending,
    attemptReconnect: attemptBtReconnect,
    hasFetchedInitialDevices,
  };
};

export type BluetoothHook = ReturnType<typeof useBluetooth>;
export type NocturneDeviceInfoHook = ReturnType<typeof useDeviceInfo>;
