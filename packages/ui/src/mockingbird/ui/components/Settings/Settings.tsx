import type { ReactNode } from "react";
import type { SettingsMenuItem } from "../../stores/SettingsStore";
import { useEffect, useRef, useState, useCallback } from "react";
import { observer } from "mobx-react-lite";
import { Transition } from "react-transition-group";
import { reaction } from "mobx";
import {
  MainMenuItemId,
  OptionsMenuItemId,
  AboutMenuItemId,
  RestartMenuItemId,
  AnimationType,
} from "../../stores/SettingsStore";
import styles from "./Settings.module.scss";
import { useCarThingStore } from "../../contexts/CarThingStore";
import MainMenu from "./MainMenu/MainMenu";
import Submenu from "./Submenu/Submenu";
import FactoryReset from "./FactoryReset/FactoryReset";
import RestartConfirm from "./RestartConfirm/RestartConfirm";
import PowerTutorial from "./PowerTutorial/PowerTutorial";
import Licenses from "./Licenses/Licenses";
import TipsOnDemand from "./TipsOnDemand/TipsOnDemand";
import DisplayAndBrightness from "./DisplayAndBrightness/DisplayAndBrightness";
import AppLaunch from "./AppLaunch/AppLaunch";
import SpotifyLaunch from "./SpotifyLaunch/SpotifyLaunch";
import PhoneCalls from "./PhoneCalls/PhoneCalls";
import Notifications from "./Notifications/Notifications";
import AirVentInterference from "./AirVentInterference/AirVentInterference";
import PhoneConnection from "./PhoneConnection/PhoneConnection";
import UnavailableSettingBanner from "./UnavailableSettingBanner/UnavailableSettingBanner";
import classNames from "classnames";
import variables from "../../styles/variables.module.scss";

const transitionDurationMs =
  parseInt(variables["transition-duration-ms"], 10) || 500;

const viewToComp: Record<string, (() => ReactNode) | undefined> = {
  [MainMenuItemId.SETTINGS_ROOT]: () => <MainMenu />,
  [OptionsMenuItemId.AIR_VENT_INTERFERENCE]: () => <AirVentInterference />,
  [OptionsMenuItemId.DISPLAY_AND_BRIGHTNESS]: () => <DisplayAndBrightness />,
  [MainMenuItemId.TIPS]: () => <TipsOnDemand />,
  [RestartMenuItemId.RESTART_CONFIRM]: () => <RestartConfirm />,
  [RestartMenuItemId.FACTORY_RESET]: () => <FactoryReset />,
  [RestartMenuItemId.POWER_OFF_TUTORIAL]: () => <PowerTutorial />,
  [MainMenuItemId.PHONE_CONNECTION]: () => <PhoneConnection />,
  [OptionsMenuItemId.APP_LAUNCH]: () => <AppLaunch />,
  [OptionsMenuItemId.SPOTIFY_LAUNCH]: () => <SpotifyLaunch />,
  [OptionsMenuItemId.PHONE_CALLS]: () => <PhoneCalls />,
  [OptionsMenuItemId.NOTIFICATIONS]: () => <Notifications />,
  [AboutMenuItemId.LICENSE]: () => <Licenses />,
};

const getComponent = (view: SettingsMenuItem) => {
  const renderView = viewToComp[view.id];
  if (renderView) return renderView();
  if (view.rows) {
    return <Submenu view={view} />;
  }
  return null;
};

const Settings = () => {
  const { settingsStore, overlayController } = useCarThingStore();
  const { viewStack } = settingsStore;
  const overlayRef = useRef<HTMLDivElement>(null);

  const [exitingSnapshot, setExitingSnapshot] = useState<string | null>(null);
  const [exitAnimType, setExitAnimType] = useState<"fade" | "slide" | null>(
    null,
  );
  const [enteringViewId, setEnteringViewId] = useState<string | null>(null);
  const prevLenRef = useRef(viewStack.length);
  const topLayerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let enterTimer: ReturnType<typeof setTimeout> | undefined;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const disposer = reaction(
      () => settingsStore.viewStack.length,
      (newLen) => {
        const prevLen = prevLenRef.current;
        if (newLen > prevLen) {
          const newView = settingsStore.viewStack[newLen - 1];
          setEnteringViewId(newView.id);
          clearTimeout(enterTimer);
          enterTimer = setTimeout(
            () => setEnteringViewId(null),
            transitionDurationMs,
          );
        } else if (newLen < prevLen && topLayerRef.current) {
          const el = topLayerRef.current;
          const snapshot = el.innerHTML;

          const animType = el.dataset.animtype;
          setExitAnimType(animType === "fade" ? "fade" : "slide");
          setExitingSnapshot(snapshot);
          clearTimeout(exitTimer);
          exitTimer = setTimeout(() => {
            setExitingSnapshot(null);
            setExitAnimType(null);
          }, transitionDurationMs);
        }
        prevLenRef.current = newLen;
      },
    );
    return () => {
      disposer();
      clearTimeout(enterTimer);
      clearTimeout(exitTimer);
    };
  }, [settingsStore]);

  const currentView = viewStack[viewStack.length - 1];

  return (
    <Transition
      in={overlayController.isSettingsShowing}
      timeout={transitionDurationMs}
      unmountOnExit
      nodeRef={overlayRef}
    >
      {(overlayState) => (
        <div
          ref={overlayRef}
          className={classNames(
            styles.settingsOverlay,
            styles[`overlay_${overlayState}`],
          )}
        >
          {viewStack.map((view, index) => {
            const isTop = index === viewStack.length - 1;
            const isRoot = index === 0;
            const isFade = view.animationType === AnimationType.FADE_IN;
            const shouldAnimateIn = view.id === enteringViewId;

            return (
              <div
                key={view.id}
                ref={isTop ? topLayerRef : undefined}
                data-animtype={isFade ? "fade" : "slide"}
                className={classNames(styles.settingsLayer, {
                  [styles.transparent]: isFade,
                  [styles.slideUpIn]: shouldAnimateIn && !isFade,
                  [styles.fadeInAnim]: shouldAnimateIn && isFade,
                })}
                style={{ zIndex: index + 1 }}
              >
                {getComponent(view)}
              </div>
            );
          })}

          {exitingSnapshot && (
            <div
              className={classNames(styles.settingsLayer, {
                [styles.slideDownOut]: exitAnimType === "slide",
                [styles.fadeOutAnim]: exitAnimType === "fade",
              })}
              style={{ zIndex: viewStack.length + 10 }}
              dangerouslySetInnerHTML={{ __html: exitingSnapshot }}
            />
          )}

          <UnavailableSettingBanner />
        </div>
      )}
    </Transition>
  );
};

export default observer(Settings);
