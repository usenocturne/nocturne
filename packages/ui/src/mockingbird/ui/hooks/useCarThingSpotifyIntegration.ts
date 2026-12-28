import type { RootStore } from "../stores/RootStore";
import type {
  SpotifyPlaybackState,
  SpotifyPlaybackItem,
  SpotifyArtist,
  SpotifyAlbum,
  SpotifyPlaylist,
  SpotifyShow,
  SpotifyImage,
  PlayerControls,
} from "../../../types";
import { useEffect, useRef, useCallback } from "react";
import { runInAction } from "mobx";
import {
  sendNocturneWsRequest,
  addGlobalWsListener,
} from "../../../hooks/useNocturned";
import {
  estimatePhoneVolumeStep,
  subscribeToPhoneVolume,
  getActiveDeviceType,
  isCurrentMediaArtwork,
  isCanonicalSpotifyItem,
} from "../../../hooks/useSpotifyPlayerState";
import { getNpvImageUrl } from "../helpers/ImageSizeHelper";
import { injectArtwork, retryImage } from "../utils/imageProxy";

/** @typedef {import("@schema/media_control").MediaNowPlayingArtworkEvent} MediaNowPlayingArtworkEvent */
/** @typedef {import("@schema/media_control").MediaNowPlayingArtworkFailedEvent} MediaNowPlayingArtworkFailedEvent */
/** @typedef {import("@schema/media_control").PhoneVolumeUpdateEvent} PhoneVolumeUpdateEvent */
/** @typedef {import("@schema/spotify").SpotifyAlbumGetRequest} SpotifyAlbumGetRequest */
/** @typedef {import("@schema/spotify").SpotifyArtistGetRequest} SpotifyArtistGetRequest */
/** @typedef {import("@schema/spotify").SpotifyPlaylistGetRequest} SpotifyPlaylistGetRequest */
/** @typedef {import("@schema/spotify").SpotifyPlayerSpeedRequest} SpotifyPlayerSpeedRequest */
/** @typedef {import("@schema/spotify").SpotifyPlayerVolumeRequest} SpotifyPlayerVolumeRequest */
/** @typedef {import("@schema/spotify").SpotifyShowGetRequest} SpotifyShowGetRequest */

const getArtistNames = (
  artistName: string,
  artists: SpotifyArtist[] | undefined,
) => {
  if (artists && artists?.length > 0) {
    return artists
      .filter((artist) => !!artist?.name)
      .map((artist) => artist.name)
      .join(", ");
  }
  return artistName;
};

const localContextTitle = (
  playback: SpotifyPlaybackState | null | undefined,
) => {
  if (!playback?.item) return "";
  const { context, item } = playback;
  if (!context) {
    if (playback.actions?.disallows?.toggling_shuffle) return "Queue";
    return item.type === "episode"
      ? item.show?.name || ""
      : item.album?.name || "";
  }
  switch (context.type) {
    case "show":
    case "episode":
      return item.show?.name || item.album?.name || "";
    case "track":
    case "album":
    case "search":
      return item.album?.name || "";
    case "artist":
      return getArtistNames("", item.artists);
    case "station":
      return null;
  }
  if (context.type === "collection" || context.uri?.includes(":collection")) {
    return context.uri?.includes("your-episodes")
      ? "Your Episodes"
      : "Liked Songs";
  }
  return null;
};

const getPlaylistName = async (contextUri: string) => {
  try {
    if (contextUri.includes("spotify:playlist:")) {
      const playlistId = contextUri.replace("spotify:playlist:", "");
      /** @type {SpotifyPlaylistGetRequest} */
      const params = {
        contentId: playlistId,
        fields: "name",
      };
      const result = await sendNocturneWsRequest<SpotifyPlaylist>(
        "spotify.playlist.get",
        params,
      );
      return result?.name || null;
    } else if (contextUri.includes("spotify:album:")) {
      const albumId = contextUri.replace("spotify:album:", "");
      /** @type {SpotifyAlbumGetRequest} */
      const params = { contentId: albumId };
      const result = await sendNocturneWsRequest<SpotifyAlbum>(
        "spotify.album.get",
        params,
      );
      return result?.name || null;
    } else if (contextUri.includes("spotify:artist:")) {
      const artistId = contextUri.replace("spotify:artist:", "");
      /** @type {SpotifyArtistGetRequest} */
      const params = { contentId: artistId };
      const result = await sendNocturneWsRequest<SpotifyArtist>(
        "spotify.artist.get",
        params,
      );
      return result?.name || null;
    } else if (contextUri.includes("spotify:show:")) {
      const showId = contextUri.replace("spotify:show:", "");
      /** @type {SpotifyShowGetRequest} */
      const params = { contentId: showId };
      const result = await sendNocturneWsRequest<SpotifyShow>(
        "spotify.show.get",
        params,
      );
      return result?.name || null;
    }
  } catch (error) {
    console.error("Error fetching context name:", error);
  }

  return null;
};

const bindUri = <T>(
  action: ((uri: string) => T) | undefined,
  uri: string | undefined,
) => (action && uri ? () => action(uri) : undefined);

export function useCarThingSpotifyIntegration(
  carThingStores: RootStore,
  currentPlayback: SpotifyPlaybackState | null | undefined,
  playerControls: PlayerControls | undefined,
) {
  const playTrack = playerControls?.playTrack;
  const pausePlayback = playerControls?.pausePlayback;
  const skipToNext = playerControls?.skipToNext;
  const skipToPrevious = playerControls?.skipToPrevious;
  const toggleShuffle = playerControls?.toggleShuffle;
  const likeTarget = playerControls?.likeTarget;
  const item = currentPlayback?.item;
  const episodeUri =
    item?.type === "episode" && !item.is_phone_media
      ? item.uri || (item.id && `spotify:episode:${item.id}`)
      : undefined;
  const likeCurrentItem =
    bindUri(playerControls?.likeTrack, episodeUri) ??
    playerControls?.likeCurrentItem;
  const unlikeCurrentItem =
    bindUri(playerControls?.unlikeTrack, episodeUri) ??
    playerControls?.unlikeCurrentItem;
  const checkCurrentItemLiked =
    bindUri(playerControls?.checkIsTrackLiked, episodeUri) ??
    playerControls?.checkCurrentItemLiked;
  const seekToPosition = playerControls?.seekToPosition;
  const setRepeatMode = playerControls?.setRepeatMode;
  const setVolume = playerControls?.setVolume;
  const volume = playerControls?.volume ?? 50;
  const phoneMediaPlay = playerControls?.phoneMediaPlay;
  const phoneMediaPause = playerControls?.phoneMediaPause;
  const phoneMediaNext = playerControls?.phoneMediaNext;
  const phoneMediaPrevious = playerControls?.phoneMediaPrevious;
  const phoneMediaVolumeUp = playerControls?.phoneMediaVolumeUp;
  const phoneMediaVolumeDown = playerControls?.phoneMediaVolumeDown;

  const getQueue = useCallback(async () => {
    try {
      const result = await sendNocturneWsRequest<{ queue?: BridgeQueueItem[] }>(
        "spotify.player.queue",
        {},
        { timeoutMs: 5000 },
      );
      return result;
    } catch (error) {
      console.warn("Failed to fetch Mockingbird queue:", error);
      return null;
    }
  }, []);

  const lastCheckedTrackId = useRef<string | null>(null);
  const lastPhoneLikedState = useRef<boolean | null>(null);
  const likeCheckTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastTrackId = useRef<string | null | undefined>(null);
  const previousSkip = useRef<Promise<boolean> | undefined>(undefined);
  const lastSeekPositionRef = useRef<number | null>(null);
  const lastSeekTimeRef = useRef(0);
  const currentImageUrlsRef = useRef<string[]>([]);
  const shouldInjectPushedArtworkRef = useRef(false);
  const volumeRef = useRef(50);
  const lastMutedDeviceRef = useRef<string | null>(null);
  const volumeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const acceptedPhoneVolumeRef = useRef<number | null>(null);
  const phoneVolumeInteractionUntilRef = useRef(0);
  const pendingPhoneVolumeReportRef = useRef<number | null>(null);

  const contextUri = currentPlayback?.context?.uri || "";
  const isStation = currentPlayback?.context?.type === "station";
  const localTitle = localContextTitle(currentPlayback);
  useEffect(() => {
    const { playingInfoUiState } = carThingStores.npvStore;
    runInAction(() => {
      playingInfoUiState.contextHeaderTitle =
        localTitle ?? (isStation ? "Radio" : "");
    });
    if (localTitle !== null || !contextUri) return;

    let cancelled = false;
    getPlaylistName(contextUri).then((name) => {
      if (cancelled || !name) return;
      runInAction(() => {
        playingInfoUiState.contextHeaderTitle = isStation
          ? `Radio · ${name}`
          : name;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [carThingStores, contextUri, isStation, localTitle]);

  useEffect(() => {
    if (!carThingStores || !currentPlayback?.item) {
      currentImageUrlsRef.current = [];
      shouldInjectPushedArtworkRef.current = false;
      if (carThingStores?.playerStore?.isOtherMediaPlaying) {
        lastTrackId.current = null;
        lastCheckedTrackId.current = null;
        lastPhoneLikedState.current = null;
        runInAction(() => {
          const {
            playingInfoUiState: info,
            controlButtonsUiState: buttons,
            volumeUiState,
          } = carThingStores.npvStore;
          carThingStores.playerStore.reset();
          info.currentItem = { uid: "", uri: "", image_uri: "" };
          info.title = "";
          info.subtitle = "";
          info.isPlayingSpotify = true;
          info.onRepeat = false;
          info.onRepeatOnce = false;
          buttons.isPlaying = false;
          buttons.isSaved = false;
          buttons.isShuffled = false;
          buttons.controlButtonSet = "music";
          buttons.showOtherMediaControls = false;
          volumeUiState.isPlayingSpotify = true;
        });
      }
      return;
    }

    const currentItem = currentPlayback.item;
    const { npvStore } = carThingStores;
    const currentTrackId = currentItem?.id;
    const isPlaying = currentPlayback.is_playing;
    const isShuffled = currentPlayback.shuffle_state;

    const trackChanged =
      currentTrackId && lastTrackId.current !== currentTrackId;

    runInAction(() => {
      if (currentItem) {
        if (trackChanged) {
          npvStore.playingInfoUiState.swipeHandler.setSwipeDirection(
            previousSkip.current ? "RIGHT" : "LEFT",
          );
          previousSkip.current = undefined;
        }
        lastTrackId.current = currentTrackId;

        npvStore.playingInfoUiState.title = currentItem.name || "Unknown Track";

        if (currentItem.type === "episode") {
          npvStore.playingInfoUiState.subtitle =
            currentItem.show?.name || "Unknown Podcast";
        } else {
          npvStore.playingInfoUiState.subtitle = getArtistNames(
            "Unknown Artist",
            currentItem.artists,
          );
        }
        let imageUri = "";
        const rawImages =
          currentItem.type === "episode"
            ? currentItem.show?.images || currentItem.images || []
            : currentItem.album?.images || [];
        if (currentItem.type === "episode") {
          imageUri =
            getNpvImageUrl(currentItem.show?.images) ||
            getNpvImageUrl(currentItem.images) ||
            "";
        } else {
          imageUri = getNpvImageUrl(currentItem.album?.images) || "";
        }
        currentImageUrlsRef.current = rawImages
          .map((img) => img?.url)
          .filter(
            (url): url is string => typeof url === "string" && url.length > 0,
          );
        shouldInjectPushedArtworkRef.current =
          !isCanonicalSpotifyItem(currentItem);

        npvStore.playingInfoUiState.currentItem = {
          uid: currentItem.id || "unknown",
          uri: currentItem.uri || "",
          image_uri: imageUri,
          name: currentItem.name || "Unknown Track",
          artist_name:
            currentItem.type === "episode"
              ? currentItem.show?.name || "Unknown Podcast"
              : getArtistNames("Unknown Artist", currentItem.artists),
        };

        if (carThingStores.queueStore) {
          carThingStores.queueStore.updateCurrent(
            imageUri,
            currentTrackId,
            currentItem.uri,
          );

          if (trackChanged)
            getQueue()
              .then((queueData) => {
                if (
                  queueData &&
                  queueData.queue &&
                  Array.isArray(queueData.queue)
                ) {
                  const formattedQueue = queueData.queue.map((item, index) => ({
                    queue_index: index,
                    uid: item.uid || "",
                    uri: item.uri ?? "",
                    name: item.name ?? "",

                    artist_name:
                      item.artist_name ||
                      (item.artists
                        ? item.artists.map((artist) => artist.name).join(", ")
                        : item.album_name || ""),
                    image_uri:
                      item.image_url || item.album?.images?.[0]?.url || "",
                    provider: "spotify",
                    identifier: item.id || item.uri?.split(":").pop() || "",
                    explicit: item.explicit || false,
                  }));

                  runInAction(() => {
                    carThingStores.queueStore.updateQueue(formattedQueue);
                  });
                }
              })
              .catch((error) => {
                console.error("Failed to fetch queue:", error);
              });
        }

        npvStore.controlButtonsUiState.isPlaying = isPlaying || false;
        npvStore.controlButtonsUiState.isShuffled = isShuffled || false;

        const isOtherMedia =
          !!currentPlayback.currently_active_application ||
          !!currentPlayback?.item?.is_phone_media;
        const isEpisode = currentItem.type === "episode";
        const isPodcastContext = currentPlayback.context?.type === "show";
        const isPodcast = isEpisode || isPodcastContext;

        if (isOtherMedia) {
          npvStore.controlButtonsUiState.controlButtonSet = "other_media";
          npvStore.controlButtonsUiState.showOtherMediaControls = true;
          npvStore.controlButtonsUiState.showPodcastControls = false;
        } else if (isPodcast) {
          npvStore.controlButtonsUiState.controlButtonSet = "podcast";
          npvStore.controlButtonsUiState.showPodcastControls = true;
          npvStore.controlButtonsUiState.showOtherMediaControls = false;
        } else {
          npvStore.controlButtonsUiState.controlButtonSet = "music";
          npvStore.controlButtonsUiState.showPodcastControls = false;
          npvStore.controlButtonsUiState.showOtherMediaControls = false;
        }

        const incomingSpeed = currentPlayback.playback_speed;
        if (
          typeof incomingSpeed === "number" &&
          isFinite(incomingSpeed) &&
          incomingSpeed > 0
        ) {
          const supportedSpeeds = [0.5, 0.8, 1, 1.2, 1.5, 1.8, 2, 2.5, 3, 3.5];
          let matchedSpeed = supportedSpeeds[0];
          for (const s of supportedSpeeds) {
            if (s <= incomingSpeed + 1e-6) {
              matchedSpeed = s;
            } else {
              break;
            }
          }
          if (npvStore.controlButtonsUiState.podcastSpeed !== matchedSpeed) {
            npvStore.controlButtonsUiState.podcastSpeed = matchedSpeed;
          }
        }

        const repeatState = currentPlayback.repeat_state;
        const newOnRepeat = repeatState === "context";
        const newOnRepeatOnce = repeatState === "track";

        npvStore.playingInfoUiState.onRepeat = newOnRepeat;
        npvStore.playingInfoUiState.onRepeatOnce = newOnRepeatOnce;
        npvStore.playingInfoUiState.isPlayingSpotify = !isOtherMedia;

        if (carThingStores.imageStore && imageUri) {
          carThingStores.imageStore.loadColor(imageUri);
        }

        npvStore.volumeUiState.isPlayingSpotify = !isOtherMedia;

        const deviceVolume = currentPlayback.device?.volume_percent;
        const deviceId = currentPlayback.device?.id ?? "";
        const muted =
          deviceVolume === 0 && lastMutedDeviceRef.current !== deviceId;
        lastMutedDeviceRef.current = deviceVolume === 0 ? deviceId : null;
        if (
          typeof deviceVolume === "number" &&
          Number.isFinite(deviceVolume) &&
          (muted || !volumeDebounceRef.current)
        ) {
          volumeRef.current = deviceVolume;
          const pct = deviceVolume / 100;
          npvStore.volumeUiState.displayVolume = pct;
          npvStore.volumeUiState.volume = pct;
          npvStore.volumeUiState.isVolumeAbove0 = deviceVolume > 0;
          if (carThingStores.volumeStore) {
            carThingStores.volumeStore.localVolume = pct;
            carThingStores.volumeStore.receivedVolume = pct;
          }
        }
      }

      if (carThingStores.playerStore) {
        const contextUri =
          currentPlayback.context?.uri || "spotify:track:unknown";

        carThingStores.playerStore.state.is_playing = isPlaying || false;
        carThingStores.playerStore.state.context_uri = contextUri;
        carThingStores.playerStore.state.track = currentItem;
        carThingStores.playerStore.state.currently_active_application =
          currentPlayback.currently_active_application || null;
      }
    });

    if (trackChanged && carThingStores.shelfStore) {
      const isPodcast = currentItem?.type === "episode";
      const currentAlbum = isPodcast ? currentItem?.show : currentItem?.album;
      const currentAlbumId = currentAlbum?.id;

      if (
        currentAlbumId &&
        currentAlbum.name &&
        currentAlbum.name !== "Not Playing"
      ) {
        const swiperUiState =
          carThingStores.shelfStore.shelfController.swiperUiState;
        const isNewAlbum =
          swiperUiState.allShelfItems[0]?.identifier !==
          `current-playing-${currentAlbumId}`;

        runInAction(() => {
          if (isNewAlbum) {
            swiperUiState.animateSliding = true;
            swiperUiState.selectedItemIndex = 0;
          }
          carThingStores.shelfStore.pushCurrentAlbum({
            id: currentAlbum.id,
            uri:
              currentAlbum.uri ||
              (isPodcast
                ? `spotify:show:${currentAlbum.id}`
                : `spotify:album:${currentAlbum.id}`),
            name: currentAlbum.name || "",
            images: currentAlbum.images || [],
            artists: isPodcast
              ? [
                  {
                    name:
                      "publisher" in currentAlbum &&
                      typeof currentAlbum.publisher === "string"
                        ? currentAlbum.publisher
                        : "Podcast",
                  },
                ]
              : currentItem?.artists || [],
          });
        });
      }
    }

    const likeIdentity = likeTarget
      ? `${likeTarget.source}:${episodeUri || likeTarget.reference || currentItem?.uri || currentTrackId}`
      : null;
    if (likeTarget?.source === "phone_media" && likeIdentity) {
      const trackChanged = likeIdentity !== lastCheckedTrackId.current;
      const stateChanged = likeTarget.liked !== lastPhoneLikedState.current;
      lastCheckedTrackId.current = likeIdentity;
      if (trackChanged || stateChanged) {
        lastPhoneLikedState.current = likeTarget.liked;
        npvStore.controlButtonsUiState.isSaved = likeTarget.liked;
      }
    } else if (
      likeIdentity &&
      likeIdentity !== lastCheckedTrackId.current &&
      checkCurrentItemLiked
    ) {
      lastCheckedTrackId.current = likeIdentity;
      lastPhoneLikedState.current = null;

      if (likeCheckTimeoutRef.current) {
        clearTimeout(likeCheckTimeoutRef.current);
      }

      likeCheckTimeoutRef.current = setTimeout(() => {
        checkCurrentItemLiked()
          .then((saved) => {
            runInAction(() => {
              npvStore.controlButtonsUiState.isSaved = saved;
            });
          })
          .catch((error) => {
            console.warn("Failed to check if track is liked:", error);
            runInAction(() => {
              npvStore.controlButtonsUiState.isSaved = false;
            });
          });
      }, 500);
    }
  }, [
    currentPlayback,
    currentPlayback?.item?.id,
    currentPlayback?.is_playing,
    currentPlayback?.shuffle_state,
    carThingStores,
    getQueue,
    checkCurrentItemLiked,
    likeTarget?.liked,
    likeTarget?.reference,
    likeTarget?.source,
  ]);

  useEffect(() => {
    if (!carThingStores?.npvStore || !playerControls) return;

    const { npvStore } = carThingStores;

    runInAction(() => {
      npvStore.controlButtonsUiState.handlePlayClick = () => {
        if (carThingStores.playerStore.isOtherMediaPlaying) {
          phoneMediaPlay?.();
        } else {
          playTrack?.();
        }
      };
      npvStore.controlButtonsUiState.handlePauseClick = () => {
        if (carThingStores.playerStore.isOtherMediaPlaying) {
          phoneMediaPause?.();
        } else {
          pausePlayback?.();
        }
      };
      npvStore.controlButtonsUiState.handleSkipNextClick = () =>
        npvStore.npvController.next();
      npvStore.controlButtonsUiState.handleSkipPrevClick = () => {
        if (
          !carThingStores.playerStore.isOtherMediaPlaying &&
          (currentPlayback?.progress_ms || 0) > 3000
        ) {
          seekToPosition?.(0);
          lastSeekPositionRef.current = 0;
          lastSeekTimeRef.current = Date.now();
        } else {
          npvStore.npvController.previous();
        }
      };
      npvStore.controlButtonsUiState.handleShuffleClick = () =>
        toggleShuffle?.(true);
      npvStore.controlButtonsUiState.handleUnshuffleClick = () =>
        toggleShuffle?.(false);

      npvStore.controlButtonsUiState.handleRepeatClick = () => {
        const onRepeat = npvStore.playingInfoUiState.onRepeat;
        const onRepeatOnce = npvStore.playingInfoUiState.onRepeatOnce;

        let nextMode;
        if (!onRepeat && !onRepeatOnce) {
          nextMode = "context";
        } else if (onRepeat) {
          nextMode = "track";
        } else {
          nextMode = "off";
        }

        setRepeatMode?.(nextMode);
        runInAction(() => {
          npvStore.playingInfoUiState.onRepeat = nextMode === "context";
          npvStore.playingInfoUiState.onRepeatOnce = nextMode === "track";
        });
      };

      npvStore.controlButtonsUiState.handlePodcastSpeedClick = () => {
        const currentSpeed = npvStore.controlButtonsUiState.podcastSpeed;
        const speeds = [0.5, 0.8, 1, 1.2, 1.5, 1.8, 2, 2.5, 3, 3.5];
        const currentIndex = speeds.indexOf(currentSpeed);
        const nextIndex = (currentIndex + 1) % speeds.length;
        const nextSpeed = speeds[nextIndex];

        runInAction(() => {
          npvStore.controlButtonsUiState.podcastSpeed = nextSpeed;
        });

        sendNocturneWsRequest("spotify.player.speed", {
          speed: nextSpeed,
        }).catch((error) =>
          console.warn("Failed to change podcast speed:", error),
        );
      };

      npvStore.controlButtonsUiState.handleSeekBackClick = () => {
        const now = Date.now();
        const useLastSeek =
          lastSeekPositionRef.current !== null &&
          now - lastSeekTimeRef.current < 3000;
        const currentPos =
          (useLastSeek
            ? lastSeekPositionRef.current
            : currentPlayback?.progress_ms) ?? 0;
        const newPosition = Math.max(0, currentPos - 15000);
        lastSeekPositionRef.current = newPosition;
        lastSeekTimeRef.current = now;
        seekToPosition?.(newPosition);
      };

      npvStore.controlButtonsUiState.handleSeekForwardClick = () => {
        const duration = currentPlayback?.item?.duration_ms || 0;
        if (!duration) return;
        const now = Date.now();
        const useLastSeek =
          lastSeekPositionRef.current !== null &&
          now - lastSeekTimeRef.current < 3000;
        const currentPos =
          (useLastSeek
            ? lastSeekPositionRef.current
            : currentPlayback?.progress_ms) ?? 0;
        const newPosition = Math.min(duration, currentPos + 15000);
        lastSeekPositionRef.current = newPosition;
        lastSeekTimeRef.current = now;
        seekToPosition?.(newPosition);
      };

      npvStore.controlButtonsUiState.handleLikeClick = async () => {
        if (likeCurrentItem) {
          const wasSaved = npvStore.controlButtonsUiState.isSaved;
          runInAction(() => {
            npvStore.controlButtonsUiState.isSaved = true;
          });
          const succeeded = await likeCurrentItem();
          if (!succeeded) {
            runInAction(() => {
              npvStore.controlButtonsUiState.isSaved = wasSaved;
            });
          }
        }
      };

      npvStore.controlButtonsUiState.handleUnlikeClick = async () => {
        if (unlikeCurrentItem) {
          const wasSaved = npvStore.controlButtonsUiState.isSaved;
          runInAction(() => {
            npvStore.controlButtonsUiState.isSaved = false;
          });
          const succeeded = await unlikeCurrentItem();
          if (!succeeded) {
            runInAction(() => {
              npvStore.controlButtonsUiState.isSaved = wasSaved;
            });
          }
        }
      };
      npvStore.controlButtonsUiState.handleAddToSavedEpisodesClick =
        npvStore.controlButtonsUiState.handleLikeClick;
      npvStore.controlButtonsUiState.handleRemoveFromSavedEpisodesClick =
        npvStore.controlButtonsUiState.handleUnlikeClick;
    });

    if (carThingStores.volumeStore) {
      const adjustVolume = (delta: number) => {
        const activeDeviceType = getActiveDeviceType();
        if (
          carThingStores.playerStore.isOtherMediaPlaying ||
          activeDeviceType === "SMARTPHONE"
        ) {
          phoneVolumeInteractionUntilRef.current = Date.now() + 2000;
          const estimatedVolume = estimatePhoneVolumeStep(
            acceptedPhoneVolumeRef.current,
            delta > 0 ? 1 : -1,
          );
          if (estimatedVolume !== null) {
            acceptedPhoneVolumeRef.current = estimatedVolume;
            volumeRef.current = estimatedVolume;
          }
          runInAction(() => {
            if (estimatedVolume !== null) {
              const pct = estimatedVolume / 100;
              npvStore.volumeUiState.displayVolume = pct;
              npvStore.volumeUiState.volume = pct;
              npvStore.volumeUiState.isVolumeAbove0 = estimatedVolume > 0;
            }
            npvStore.volumeUiState.resetShowVolumeTimer();
          });
          if (delta > 0) {
            phoneMediaVolumeUp?.();
          } else {
            phoneMediaVolumeDown?.();
          }
          return;
        }

        const current = volumeRef.current;
        const newVolume = Math.max(0, Math.min(100, current + delta));
        volumeRef.current = newVolume;

        runInAction(() => {
          const pct = newVolume / 100;
          npvStore.volumeUiState.displayVolume = pct;
          npvStore.volumeUiState.volume = pct;
          npvStore.volumeUiState.isVolumeAbove0 = newVolume > 0;
          npvStore.volumeUiState.resetShowVolumeTimer();
        });

        if (volumeDebounceRef.current) clearTimeout(volumeDebounceRef.current);
        volumeDebounceRef.current = setTimeout(() => {
          volumeDebounceRef.current = null;
        }, 1500);

        /** @type {SpotifyPlayerVolumeRequest} */
        const params = { volumePercent: Math.round(newVolume) };
        sendNocturneWsRequest("spotify.player.volume", params, {
          timeoutMs: 3000,
        }).catch((error) => console.warn("Failed to change volume:", error));
      };

      const increaseVolume = () => adjustVolume(6.25);
      const decreaseVolume = () => adjustVolume(-6.25);

      carThingStores.volumeStore.increaseVolume = increaseVolume;
      carThingStores.volumeStore.decreaseVolume = decreaseVolume;

      window.carThingVolumeUp = increaseVolume;
      window.carThingVolumeDown = decreaseVolume;
      window.carThingShowVolume = () =>
        npvStore.volumeUiState.resetShowVolumeTimer();
    }

    npvStore.npvController.next = () => {
      previousSkip.current = undefined;
      npvStore.playingInfoUiState.swipeHandler.setSwipeDirection("LEFT");
      if (carThingStores.playerStore.isOtherMediaPlaying) {
        phoneMediaNext?.();
      } else {
        skipToNext?.();
      }
    };

    npvStore.npvController.previous = () => {
      const request = carThingStores.playerStore.isOtherMediaPlaying
        ? phoneMediaPrevious?.()
        : skipToPrevious?.();
      previousSkip.current = request;
      request?.then((succeeded) => {
        if (!succeeded && previousSkip.current === request) {
          previousSkip.current = undefined;
        }
      });
    };

    window.carThingSkipNext = () => npvStore.npvController.next();
    window.carThingSkipPrev = () => npvStore.npvController.previous();

    if (carThingStores.playerStore) {
      carThingStores.playerStore.skipToIndex = (queueIndex, uid) => {
        if (!uid) {
          console.warn(
            "skipToIndex: no uid provided, cannot jump to queue item",
          );
          return;
        }
        const contextUri = carThingStores.playerStore.state.context_uri || "";
        const params: { uid: string; context_uri?: string } = { uid };
        if (contextUri) {
          params.context_uri = contextUri;
        }
        sendNocturneWsRequest("spotify.player.next", params, {
          timeoutMs: 5000,
        }).catch((err) => {
          console.error("skipToIndex failed:", err);
        });
      };
      carThingStores.playerStore.setPlaying = (playing) => {
        if (carThingStores.playerStore.isOtherMediaPlaying) {
          if (playing) phoneMediaPlay?.();
          else phoneMediaPause?.();
        } else {
          if (playing) playTrack?.();
          else pausePlayback?.();
        }
      };

      carThingStores.playerStore.play = () => {
        if (carThingStores.playerStore.isOtherMediaPlaying) {
          phoneMediaPlay?.();
        } else {
          playTrack?.();
        }
      };

      carThingStores.playerStore.pause = () => {
        if (carThingStores.playerStore.isOtherMediaPlaying) {
          phoneMediaPause?.();
        } else {
          pausePlayback?.();
        }
      };
    }
  }, [
    carThingStores,
    playerControls,
    playTrack,
    pausePlayback,
    skipToNext,
    skipToPrevious,
    toggleShuffle,
    likeCurrentItem,
    unlikeCurrentItem,
    currentPlayback,
  ]);

  useEffect(() => {
    const isPhoneMedia = currentPlayback?.item?.is_phone_media === true;
    const isSmartphoneDevice =
      currentPlayback?.device?.type?.toUpperCase() === "SMARTPHONE";

    if (!isPhoneMedia && !isSmartphoneDevice) {
      acceptedPhoneVolumeRef.current = null;
      pendingPhoneVolumeReportRef.current = null;
      phoneVolumeInteractionUntilRef.current = 0;
    }
  }, [currentPlayback?.device?.type, currentPlayback?.item?.is_phone_media]);

  useEffect(() => {
    return () => {
      if (likeCheckTimeoutRef.current) {
        clearTimeout(likeCheckTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const cleanup = addGlobalWsListener("carthing-artwork", {
      /**
       * @param {{ type?: string, topic?: string, data?: MediaNowPlayingArtworkEvent | MediaNowPlayingArtworkFailedEvent }} data
       */
      onMessage: (data) => {
        if (data.type !== "event") return;

        if (
          data.topic === "media.now_playing.artwork" ||
          data.topic === "media.nowPlaying.artwork"
        ) {
          if (!isCurrentMediaArtwork(data.data)) {
            return;
          }

          const payload = data.data;
          const base64 =
            payload && typeof payload === "object" && "data" in payload
              ? payload.data
              : undefined;
          if (
            typeof base64 === "string" &&
            base64.trim() !== "" &&
            shouldInjectPushedArtworkRef.current &&
            currentImageUrlsRef.current.length > 0
          ) {
            injectArtwork(currentImageUrlsRef.current, base64);
          }
        } else if (
          data.topic === "media.now_playing.artwork.failed" ||
          data.topic === "media.nowPlaying.artwork.failed"
        ) {
          if (!shouldInjectPushedArtworkRef.current) return;
          const urls = currentImageUrlsRef.current;
          for (const url of urls) {
            retryImage(url);
          }
        }
      },
    });

    return cleanup;
  }, []);

  useEffect(() => {
    if (!carThingStores?.npvStore) return;
    const { npvStore } = carThingStores;

    const applyPhoneVolume = (volumePercent: number, shouldShow: boolean) => {
      const pct = volumePercent / 100;
      volumeRef.current = volumePercent;
      runInAction(() => {
        npvStore.volumeUiState.displayVolume = pct;
        npvStore.volumeUiState.volume = pct;
        npvStore.volumeUiState.isVolumeAbove0 = volumePercent > 0;
        if (shouldShow) {
          npvStore.volumeUiState.resetShowVolumeTimer();
        }
      });
    };

    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const settlePhoneVolumeAfterInteraction = () => {
      if (settleTimer) clearTimeout(settleTimer);
      const remainingMs = phoneVolumeInteractionUntilRef.current - Date.now();
      settleTimer = setTimeout(
        () => {
          settleTimer = null;
          if (Date.now() < phoneVolumeInteractionUntilRef.current) {
            settlePhoneVolumeAfterInteraction();
            return;
          }
          const reportedVolume = pendingPhoneVolumeReportRef.current;
          pendingPhoneVolumeReportRef.current = null;
          if (reportedVolume === null) return;
          acceptedPhoneVolumeRef.current = reportedVolume;
          applyPhoneVolume(reportedVolume, false);
        },
        Math.max(0, remainingMs) + 50,
      );
    };

    /** @param {PhoneVolumeUpdateEvent["volumePercent"]} volumePercent */
    const unsubscribe = subscribeToPhoneVolume((volumePercent) => {
      const now = Date.now();
      const previousPhoneVolume = acceptedPhoneVolumeRef.current;
      const isLocalPhoneVolumeInteraction =
        now < phoneVolumeInteractionUntilRef.current;

      if (isLocalPhoneVolumeInteraction && previousPhoneVolume !== null) {
        pendingPhoneVolumeReportRef.current = volumePercent;
        runInAction(() => {
          npvStore.volumeUiState.resetShowVolumeTimer();
        });
        settlePhoneVolumeAfterInteraction();
        return;
      }

      pendingPhoneVolumeReportRef.current = null;
      acceptedPhoneVolumeRef.current = volumePercent;

      if (previousPhoneVolume === null) {
        applyPhoneVolume(volumePercent, isLocalPhoneVolumeInteraction);
        return;
      }

      if (volumePercent === previousPhoneVolume) {
        applyPhoneVolume(volumePercent, isLocalPhoneVolumeInteraction);
        return;
      }

      applyPhoneVolume(volumePercent, true);
    });

    return () => {
      unsubscribe();
      if (settleTimer) clearTimeout(settleTimer);
    };
  }, [carThingStores]);

  return {
    currentPlayback,
    isLoading: false,
  };
}

interface BridgeQueueItem extends SpotifyPlaybackItem {
  uid?: string;
  artist_name?: string;
  image_url?: string;
  album_name?: string;
}
