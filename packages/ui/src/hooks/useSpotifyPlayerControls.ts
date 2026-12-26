import {
  useCallback,
  useState,
  useContext,
  useRef,
  useEffect,
  useMemo,
} from "react";
import React from "react";
import { flushSync } from "react-dom";
import { generateRandomString, getErrorMessage } from "../utils/helpers";
import { useSpotifyWebSocket } from "./useSpotifyWebSocket";
import { createDeferredSpotifyRefresh } from "./spotifyRequestLifecycle";
import {
  getPhoneNetworkStatus,
  sendNocturneWsRequest,
  subscribePhoneNetworkStatus,
} from "./useNocturned";
import { getActiveDeviceType } from "./useSpotifyPlayerState";
import type { SpotifyPlaybackState as SpotifyPlayback } from "../types";

/** @typedef {import("@schema/spotify").SpotifyDjSignalRequest} SpotifyDjSignalRequest */
/** @typedef {import("@schema/spotify").SpotifyPlayerSpeedRequest} SpotifyPlayerSpeedRequest */

export interface PlaybackIntent {
  trackUriToPlay?: string | null;
  contextUriToPlay?: string | null;
  urisToPlay?: string[] | null;
  playlistPosition?: number;
}
type OpenDeviceSwitcher = (intent?: PlaybackIntent | null) => void;

export const DeviceSwitcherContext = React.createContext<{
  openDeviceSwitcher: OpenDeviceSwitcher;
}>({ openDeviceSwitcher: () => {} });

export const isMissingPlaybackDevice = (message: string) =>
  message.includes("NO_ACTIVE_DEVICE") ||
  message.includes("No active Spotify Connect device") ||
  message.includes("No active device") ||
  message.includes("No playback devices available");

export const shouldUsePhoneHidControls = (
  currentPlayback: SpotifyPlayback | null | undefined,
  phoneNetworkStatus: string,
  activeDeviceType: string | null = null,
): boolean => {
  if (phoneNetworkStatus !== "disconnected") return false;

  const playbackDeviceType = currentPlayback?.device?.type;
  const normalizedPlaybackDeviceType =
    typeof playbackDeviceType === "string"
      ? playbackDeviceType.trim().toUpperCase()
      : null;
  const normalizedActiveDeviceType =
    typeof activeDeviceType === "string"
      ? activeDeviceType.trim().toUpperCase()
      : null;
  const effectivePlaybackDeviceType =
    normalizedPlaybackDeviceType && normalizedPlaybackDeviceType !== "UNKNOWN"
      ? normalizedPlaybackDeviceType
      : normalizedActiveDeviceType;

  return effectivePlaybackDeviceType === "SMARTPHONE";
};

export const getPlaybackLikeTarget = (
  currentPlayback: SpotifyPlayback | null | undefined,
): {
  source: "spotify" | "spotify_local" | "phone_media";
  reference: string | null;
  liked: boolean;
} => {
  const item = currentPlayback?.item;
  if (item?.is_phone_media === true) {
    return {
      source: "phone_media",
      reference: item.id || item.uri || null,
      liked: item.is_liked === true,
    };
  }
  if (
    item?.is_local === true ||
    item?.uri?.toLowerCase().startsWith("spotify:local:")
  ) {
    return {
      source: "spotify_local",
      reference:
        typeof item.uri === "string" &&
        item.uri.toLowerCase().startsWith("spotify:local:")
          ? item.uri
          : null,
      liked: false,
    };
  }
  return {
    source: "spotify",
    reference: item?.id || null,
    liked: false,
  };
};

export function useSpotifyPlayerControls(
  currentPlayback: SpotifyPlayback | null = null,
  onDeviceNeeded?: OpenDeviceSwitcher,
) {
  const [volume, setVolumeState] = useState(50);
  const [isAdjustingVolume, setIsAdjustingVolume] = useState(false);
  const volumeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const volumeQueueRef = useRef<Array<{ volume: number; direction: string }>>(
    [],
  );
  const isVolumeProcessingRef = useRef(false);
  const lastVolumeUpdateTimeRef = useRef(0);
  const lastManualVolumeChangeRef = useRef(0);
  const lastSentVolumeRef = useRef<number | null>(null);
  const lastReportedVolumeRef = useRef<number | null>(null);
  const volumeRef = useRef(50);
  const switcher = useContext(DeviceSwitcherContext);
  const openDeviceSwitcher = onDeviceNeeded ?? switcher.openDeviceSwitcher;
  const [phoneNetworkStatus, setPhoneNetworkStatus] = useState(
    getPhoneNetworkStatus(),
  );

  useEffect(() => subscribePhoneNetworkStatus(setPhoneNetworkStatus), []);

  const isLocalMedia = currentPlayback?.item?.is_local === true;
  const isPhoneMedia = currentPlayback?.item?.is_phone_media === true;
  const isSmartphoneDevice =
    currentPlayback?.device?.type?.toUpperCase() === "SMARTPHONE";
  const usePhoneHidControls = shouldUsePhoneHidControls(
    currentPlayback,
    phoneNetworkStatus,
    getActiveDeviceType(),
  );

  const {
    isSpotifyReady,
    isLoading,
    error,
    playTrack: playTrackWS,
    playTrackAtPosition,
    pausePlayback: pausePlaybackWS,
    skipToNext: skipToNextWS,
    skipToPrevious: skipToPreviousWS,
    seekToPosition: seekToPositionWS,
    setVolume: setVolumeWS,
    toggleShuffle: toggleShuffleWS,
    setRepeatMode: setRepeatModeWS,
    checkIsTrackSaved,
    saveTrack,
    removeTrack,
    transferPlayback,
    getDevices,
    getPlayerState,
    sendSpotifyCommand,
  } = useSpotifyWebSocket();

  const deferredRefresh = useMemo(
    () =>
      createDeferredSpotifyRefresh(
        (signal) => getPlayerState(signal),
        (error) =>
          console.error(
            "Error fetching player state after play:",
            getErrorMessage(error),
          ),
      ),
    [getPlayerState],
  );
  useEffect(() => {
    deferredRefresh.activate();
    return () => deferredRefresh.dispose();
  }, [deferredRefresh]);

  useEffect(() => {
    return () => {
      if (volumeTimeoutRef.current) {
        clearTimeout(volumeTimeoutRef.current);
      }
    };
  }, []);

  const prevDeviceIdRef = useRef<string | null>(null);
  useEffect(() => {
    const currentDeviceId = currentPlayback?.device?.id;
    if (currentDeviceId !== prevDeviceIdRef.current) {
      lastSentVolumeRef.current = null;
      lastReportedVolumeRef.current = null;
      volumeQueueRef.current.length = 0;
      prevDeviceIdRef.current = currentDeviceId ?? null;
    }
  }, [currentPlayback?.device?.id]);

  const updateVolumeFromDevice = useCallback(
    (deviceVolume: number | undefined) => {
      if (isPhoneMedia || isSmartphoneDevice) {
        return;
      }

      if (deviceVolume === undefined || !Number.isFinite(deviceVolume)) {
        return;
      }

      const muted = deviceVolume === 0 && lastReportedVolumeRef.current !== 0;
      lastReportedVolumeRef.current = deviceVolume;
      if (muted) {
        volumeQueueRef.current.length = 0;
        lastSentVolumeRef.current = null;
      } else if (isAdjustingVolume) {
        return;
      }

      const expectedVolume = lastSentVolumeRef.current;

      const timeSinceManualChange =
        Date.now() - lastManualVolumeChangeRef.current;
      if (
        expectedVolume === null ||
        deviceVolume === expectedVolume ||
        timeSinceManualChange > 10000
      ) {
        volumeRef.current = deviceVolume;
        setVolumeState(deviceVolume);
      }
    },
    [isAdjustingVolume, isPhoneMedia, isSmartphoneDevice],
  );

  const sendPhoneMediaControl = useCallback(async (method: string) => {
    try {
      const response = await sendNocturneWsRequest(method, {});
      return response?.status !== "unsupported";
    } catch (err) {
      console.error(`Error sending phone media control (${method}):`, err);
      return false;
    }
  }, []);

  const playTrack = useCallback(
    async (
      trackUri: string | null = null,
      contextUri: string | null = null,
      uris: string[] | null = null,
      deviceId: string | null = null,
      playlistPosition?: number,
    ) => {
      const refreshGeneration = deferredRefresh.generation;
      const isResumePlaybackRequest =
        !trackUri && !contextUri && !deviceId && (!uris || uris.length === 0);

      if (isResumePlaybackRequest && usePhoneHidControls) {
        return sendPhoneMediaControl("media.control.play");
      }

      if (!isSpotifyReady) return false;

      try {
        if (contextUri && playlistPosition !== undefined) {
          await playTrackAtPosition(contextUri, playlistPosition, deviceId);
        } else {
          await playTrackWS(trackUri, contextUri, uris, deviceId);
        }
        deferredRefresh.schedule(refreshGeneration);
        return true;
      } catch (err) {
        const errorMessage = getErrorMessage(err);
        const activeDeviceType = getActiveDeviceType();
        const shouldFallbackToPhoneMediaPlay =
          isResumePlaybackRequest &&
          (isSmartphoneDevice || activeDeviceType === "SMARTPHONE");

        if (shouldFallbackToPhoneMediaPlay) {
          console.warn(
            "Spotify resume failed on smartphone; falling back to phone media play:",
            errorMessage,
          );

          const fallbackSucceeded =
            await sendPhoneMediaControl("media.control.play");

          if (fallbackSucceeded) {
            deferredRefresh.schedule(refreshGeneration, 300);
            return true;
          }
        }

        if (isMissingPlaybackDevice(errorMessage) && !deviceId) {
          openDeviceSwitcher({
            trackUriToPlay: trackUri,
            contextUriToPlay: contextUri,
            urisToPlay: uris,
            playlistPosition,
          });
        }
        console.error("Error playing track:", errorMessage);
        return false;
      }
    },
    [
      isSpotifyReady,
      playTrackWS,
      playTrackAtPosition,
      openDeviceSwitcher,
      deferredRefresh,
      isSmartphoneDevice,
      sendPhoneMediaControl,
      usePhoneHidControls,
    ],
  );

  const pausePlayback = useCallback(async () => {
    if (usePhoneHidControls) {
      return sendPhoneMediaControl("media.control.pause");
    }

    if (!isSpotifyReady) return false;

    try {
      await pausePlaybackWS();
      setTimeout(async () => {
        try {
          await getPlayerState();
        } catch (err) {
          console.error(
            "Error fetching player state after pause:",
            getErrorMessage(err),
          );
        }
      }, 100);
      return true;
    } catch (err) {
      if (getErrorMessage(err).includes("No playback devices available")) {
        if (openDeviceSwitcher) {
          openDeviceSwitcher({});
        }
      }
      console.error("Error pausing playback:", getErrorMessage(err));
      return false;
    }
  }, [
    isSpotifyReady,
    pausePlaybackWS,
    getPlayerState,
    openDeviceSwitcher,
    sendPhoneMediaControl,
    usePhoneHidControls,
  ]);

  const skipToNext = useCallback(async () => {
    if (usePhoneHidControls) {
      return sendPhoneMediaControl("media.control.next");
    }

    if (!isSpotifyReady) return false;

    try {
      await skipToNextWS();
      setTimeout(async () => {
        try {
          await getPlayerState();
        } catch (err) {
          console.error(
            "Error fetching player state after skip next:",
            getErrorMessage(err),
          );
        }
      }, 100);
      return true;
    } catch (err) {
      if (getErrorMessage(err).includes("No playback devices available")) {
        if (openDeviceSwitcher) {
          openDeviceSwitcher({});
        }
      }
      console.error("Error skipping to next track:", getErrorMessage(err));
      return false;
    }
  }, [
    isSpotifyReady,
    skipToNextWS,
    getPlayerState,
    openDeviceSwitcher,
    sendPhoneMediaControl,
    usePhoneHidControls,
  ]);

  const skipToPrevious = useCallback(async () => {
    if (usePhoneHidControls) {
      return sendPhoneMediaControl("media.control.previous");
    }

    if (!isSpotifyReady) return false;

    try {
      await skipToPreviousWS();
      setTimeout(async () => {
        try {
          await getPlayerState();
        } catch (err) {
          console.error(
            "Error fetching player state after skip previous:",
            getErrorMessage(err),
          );
        }
      }, 100);
      return true;
    } catch (err) {
      if (getErrorMessage(err).includes("No playback devices available")) {
        if (openDeviceSwitcher) {
          openDeviceSwitcher({});
        }
      }
      console.error("Error skipping to previous track:", getErrorMessage(err));
      return false;
    }
  }, [
    isSpotifyReady,
    skipToPreviousWS,
    getPlayerState,
    openDeviceSwitcher,
    sendPhoneMediaControl,
    usePhoneHidControls,
  ]);

  const seekToPosition = useCallback(
    async (positionMs: number) => {
      if (!isSpotifyReady) return false;

      try {
        await seekToPositionWS(positionMs);
        return true;
      } catch (err) {
        if (getErrorMessage(err).includes("No playback devices available")) {
          if (openDeviceSwitcher) {
            openDeviceSwitcher({});
          }
        }
        console.error("Error seeking to position:", getErrorMessage(err));
        return false;
      }
    },
    [isSpotifyReady, seekToPositionWS, openDeviceSwitcher],
  );

  const processVolumeQueue = useCallback(async () => {
    if (
      isVolumeProcessingRef.current ||
      volumeQueueRef.current.length === 0 ||
      !isSpotifyReady
    ) {
      return;
    }

    isVolumeProcessingRef.current = true;

    const latest = volumeQueueRef.current.pop();
    if (!latest) {
      isVolumeProcessingRef.current = false;
      return;
    }
    const latestVolume = latest.volume;
    const direction = latest.direction;
    volumeQueueRef.current = [];

    const now = Date.now();
    const timeSinceLastUpdate = now - lastVolumeUpdateTimeRef.current;
    const minInterval = 100;

    const processRequest = async () => {
      try {
        if (lastSentVolumeRef.current !== latestVolume) return;
        await setVolumeWS(latestVolume);
        lastVolumeUpdateTimeRef.current = Date.now();
      } catch (err) {
        console.error("Error setting volume:", getErrorMessage(err));
        if (lastSentVolumeRef.current !== latestVolume) return;

        try {
          if (direction === "up") {
            await sendNocturneWsRequest("media.control.volumeUp", {});
          } else if (direction === "down") {
            await sendNocturneWsRequest("media.control.volumeDown", {});
          }
        } catch (fallbackErr) {
          console.error("Error with phone media volume fallback:", fallbackErr);
        }

        if (getErrorMessage(err).includes("NO_ACTIVE_DEVICE")) {
          if (openDeviceSwitcher) {
            openDeviceSwitcher();
          }
        }
      } finally {
        const processingDelay = Math.max(0, minInterval - (Date.now() - now));

        volumeTimeoutRef.current = setTimeout(() => {
          isVolumeProcessingRef.current = false;
          if (volumeQueueRef.current.length > 0) {
            processVolumeQueue();
          } else {
            setIsAdjustingVolume(false);
          }
        }, processingDelay);
      }
    };

    if (timeSinceLastUpdate < minInterval) {
      const delay = minInterval - timeSinceLastUpdate;
      volumeTimeoutRef.current = setTimeout(processRequest, delay);
    } else {
      await processRequest();
    }
  }, [isSpotifyReady, setVolumeWS, openDeviceSwitcher]);

  const setVolume = useCallback(
    async (volumePercent: number) => {
      if (!isSpotifyReady) return false;

      if (isPhoneMedia) {
        return false;
      }

      const activeDeviceType = getActiveDeviceType();
      if (activeDeviceType === "SMARTPHONE") {
        const direction = volumePercent > volumeRef.current ? "up" : "down";
        try {
          if (direction === "up") {
            await sendNocturneWsRequest("media.control.volumeUp", {});
          } else {
            await sendNocturneWsRequest("media.control.volumeDown", {});
          }
          return true;
        } catch (err) {
          console.error("Error adjusting phone volume:", err);
          return false;
        }
      }

      const boundedVolume = Math.max(
        0,
        Math.min(100, Math.round(volumePercent)),
      );

      if (boundedVolume !== volumeRef.current) {
        const direction = boundedVolume > volumeRef.current ? "up" : "down";
        volumeRef.current = boundedVolume;
        lastManualVolumeChangeRef.current = Date.now();
        lastSentVolumeRef.current = boundedVolume;
        setVolumeState(boundedVolume);
        setIsAdjustingVolume(true);

        volumeQueueRef.current.push({ volume: boundedVolume, direction });

        if (!isVolumeProcessingRef.current) {
          processVolumeQueue();
        }
      }

      return true;
    },
    [isSpotifyReady, processVolumeQueue, isPhoneMedia],
  );

  const adjustVolumeByDelta = useCallback(
    async (delta: number) => {
      if (!isSpotifyReady) return false;
      if (isPhoneMedia) return false;

      const activeDeviceType = getActiveDeviceType();
      if (activeDeviceType === "SMARTPHONE") {
        const direction = delta > 0 ? "up" : "down";
        try {
          if (direction === "up") {
            await sendNocturneWsRequest("media.control.volumeUp", {});
          } else {
            await sendNocturneWsRequest("media.control.volumeDown", {});
          }
          return true;
        } catch (err) {
          console.error("Error adjusting phone volume:", err);
          return false;
        }
      }

      const current = volumeRef.current;
      const newVolume = Math.max(0, Math.min(100, Math.round(current + delta)));

      if (newVolume === current) {
        return true;
      }

      const direction = newVolume > current ? "up" : "down";
      volumeRef.current = newVolume;
      lastManualVolumeChangeRef.current = Date.now();
      lastSentVolumeRef.current = newVolume;
      flushSync(() => {
        setVolumeState(newVolume);
      });
      setIsAdjustingVolume(true);

      volumeQueueRef.current.push({ volume: newVolume, direction });

      if (!isVolumeProcessingRef.current) {
        processVolumeQueue();
      }

      return true;
    },
    [isSpotifyReady, processVolumeQueue, isPhoneMedia],
  );

  const checkIsTrackLiked = useCallback(
    async (trackId: string) => {
      if (!isSpotifyReady || !trackId) return false;

      try {
        const result = await checkIsTrackSaved(trackId);
        const arr = Array.isArray(result) ? result : result?.results;
        return arr?.[0] === true || arr?.[0] === 1;
      } catch (err) {
        console.error(
          "Error checking if track is liked:",
          getErrorMessage(err),
        );
        return false;
      }
    },
    [isSpotifyReady, checkIsTrackSaved],
  );

  const likeTrack = useCallback(
    async (trackId: string) => {
      if (!isSpotifyReady || !trackId) return false;

      try {
        await saveTrack(trackId);
        return true;
      } catch (err) {
        console.error("Error liking track:", getErrorMessage(err));
        return false;
      }
    },
    [isSpotifyReady, saveTrack],
  );

  const unlikeTrack = useCallback(
    async (trackId: string) => {
      if (!isSpotifyReady || !trackId) return false;

      try {
        await removeTrack(trackId);
        return true;
      } catch (err) {
        console.error("Error unliking track:", getErrorMessage(err));
        return false;
      }
    },
    [isSpotifyReady, removeTrack],
  );

  const likeTarget = getPlaybackLikeTarget(currentPlayback);
  const checkCurrentItemLiked = useCallback(async () => {
    if (likeTarget.source === "phone_media") return likeTarget.liked;
    if (!likeTarget.reference) return false;
    return checkIsTrackLiked(likeTarget.reference);
  }, [
    checkIsTrackLiked,
    likeTarget.liked,
    likeTarget.reference,
    likeTarget.source,
  ]);

  const likeCurrentItem = useCallback(() => {
    if (likeTarget.source === "phone_media") {
      return sendPhoneMediaControl("media.control.like");
    }
    if (!likeTarget.reference) return Promise.resolve(false);
    return likeTrack(likeTarget.reference);
  }, [
    likeTarget.reference,
    likeTarget.source,
    likeTrack,
    sendPhoneMediaControl,
  ]);

  const unlikeCurrentItem = useCallback(() => {
    if (likeTarget.source === "phone_media") {
      return sendPhoneMediaControl("media.control.unlike");
    }
    if (!likeTarget.reference) return Promise.resolve(false);
    return unlikeTrack(likeTarget.reference);
  }, [
    likeTarget.reference,
    likeTarget.source,
    sendPhoneMediaControl,
    unlikeTrack,
  ]);

  const toggleShuffle = useCallback(
    async (state: boolean) => {
      if (usePhoneHidControls) {
        return sendPhoneMediaControl("media.control.shuffle");
      }

      if (!isSpotifyReady) return false;

      try {
        await toggleShuffleWS(state);
        return true;
      } catch (err) {
        console.error("Error toggling shuffle:", getErrorMessage(err));
        return false;
      }
    },
    [
      isSpotifyReady,
      toggleShuffleWS,
      sendPhoneMediaControl,
      usePhoneHidControls,
    ],
  );

  const setRepeatMode = useCallback(
    async (state: string) => {
      if (state !== "off" && state !== "track" && state !== "context")
        throw new Error("Invalid repeat mode");
      if (usePhoneHidControls) {
        return sendPhoneMediaControl("media.control.repeat");
      }

      if (!isSpotifyReady) return false;

      try {
        await setRepeatModeWS(state);
        return true;
      } catch (err) {
        console.error("Error setting repeat mode:", getErrorMessage(err));
        return false;
      }
    },
    [
      isSpotifyReady,
      setRepeatModeWS,
      sendPhoneMediaControl,
      usePhoneHidControls,
    ],
  );

  const playDJMix = useCallback(
    async (deviceId: string | null = null) => {
      if (!isSpotifyReady) return false;

      try {
        void deviceId;
        await sendSpotifyCommand("spotify.dj.start", {});
        return true;
      } catch (err) {
        console.error("Error playing DJ mix:", err);
        return false;
      }
    },
    [isSpotifyReady, sendSpotifyCommand],
  );

  const sendDJSignal = useCallback(
    async (deviceId: string | null = null) => {
      if (!isSpotifyReady) return false;

      try {
        /** @type {SpotifyDjSignalRequest} */
        const params = {
          signal: "device_selected",
          payload: deviceId ? { device_id: deviceId } : null,
        };
        await sendSpotifyCommand("spotify.dj.signal", params);
        return true;
      } catch (err) {
        console.error("Error sending DJ signal:", err);
        return false;
      }
    },
    [isSpotifyReady, sendSpotifyCommand],
  );

  const getCurrentDeviceOptions = useCallback(async () => {
    if (!isSpotifyReady) return null;

    try {
      return {
        playback_speed: currentPlayback?.playback_speed || 1,
      };
    } catch (err) {
      console.error("Error getting device options:", err);
      return null;
    }
  }, [isSpotifyReady, currentPlayback]);

  const setPlaybackSpeed = useCallback(
    async (speed: number) => {
      if (!isSpotifyReady) return false;

      try {
        const playerState = await getPlayerState();
        const deviceId = playerState?.device?.id;

        if (!deviceId) {
          console.error("No active device found for speed change");
          return false;
        }

        /** @type {SpotifyPlayerSpeedRequest} */
        const params = {
          speed: speed,
        };
        void deviceId;
        await sendSpotifyCommand("spotify.player.speed", params);

        return true;
      } catch (err) {
        console.error("Error setting playback speed:", err);
        return false;
      }
    },
    [isSpotifyReady, sendSpotifyCommand, getPlayerState],
  );

  const phoneMediaPlay = useCallback(
    () => sendPhoneMediaControl("media.control.play"),
    [sendPhoneMediaControl],
  );

  const phoneMediaPause = useCallback(
    () => sendPhoneMediaControl("media.control.pause"),
    [sendPhoneMediaControl],
  );

  const phoneMediaNext = useCallback(
    () => sendPhoneMediaControl("media.control.next"),
    [sendPhoneMediaControl],
  );

  const phoneMediaPrevious = useCallback(
    () => sendPhoneMediaControl("media.control.previous"),
    [sendPhoneMediaControl],
  );

  const phoneMediaShuffle = useCallback(
    () => sendPhoneMediaControl("media.control.shuffle"),
    [sendPhoneMediaControl],
  );

  const phoneMediaRepeat = useCallback(
    () => sendPhoneMediaControl("media.control.repeat"),
    [sendPhoneMediaControl],
  );

  const phoneMediaVolumeUp = useCallback(
    () => sendPhoneMediaControl("media.control.volumeUp"),
    [sendPhoneMediaControl],
  );

  const phoneMediaVolumeDown = useCallback(
    () => sendPhoneMediaControl("media.control.volumeDown"),
    [sendPhoneMediaControl],
  );

  return {
    playTrack,
    pausePlayback,
    skipToNext,
    skipToPrevious,
    seekToPosition,
    setVolume,
    adjustVolumeByDelta,
    volume,
    isAdjustingVolume,
    updateVolumeFromDevice,
    toggleShuffle,
    setRepeatMode,
    checkIsTrackLiked,
    likeTrack,
    unlikeTrack,
    likeTarget,
    checkCurrentItemLiked,
    likeCurrentItem,
    unlikeCurrentItem,
    playDJMix,
    sendDJSignal,
    setPlaybackSpeed,
    getCurrentDeviceOptions,
    isLoading,
    error,
    phoneMediaPlay,
    phoneMediaPause,
    phoneMediaNext,
    phoneMediaPrevious,
    phoneMediaShuffle,
    phoneMediaRepeat,
    phoneMediaVolumeUp,
    phoneMediaVolumeDown,
    usePhoneHidControls,
  };
}

export type SpotifyPlayerControlsHook = ReturnType<
  typeof useSpotifyPlayerControls
>;
