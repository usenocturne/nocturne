import { expect, mock, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../../test/component";
import * as daemon from "../../hooks/useNocturned";
import * as settings from "../../contexts/SettingsContext";
import * as ota from "../../contexts/OTAContext";
import SoftwareUpdate from "./SoftwareUpdate";

const { render, find, spy } = componentTest(SoftwareUpdate);
const restart = () => find(({ props }) => props.children === "Restart");

for (const failure of ["request rejected", "reboot declined"]) {
  test(
    failure + " leaves the staged image visible and restart retryable",
    async () => {
      spy(console, "error").mockImplementation(() => {});
      spy(settings, "useSettings").mockReturnValue({ settings: {} });
      spy(daemon, "useNocturneInfo").mockReturnValue({ version: "4.1.0" });
      const staged = { isComplete: true, kind: "image", version: "4.2.0" };
      staged.clearOtaProgress = mock(() => {
        staged.isComplete = false;
      });
      spy(ota, "useOTA").mockReturnValue(staged);
      const request = spy(daemon, "sendNocturneWsRequest").mockResolvedValue({
        success: true,
      });
      if (failure === "request rejected")
        request.mockRejectedValueOnce(new Error(failure));
      else request.mockResolvedValueOnce({ success: false, error: failure });
      await render();
      await act(async () => restart().props.onClick());
      expect(request).toHaveBeenCalledWith("device.power.reboot", {});
      expect(staged.clearOtaProgress).not.toHaveBeenCalled();
      expect(find(({ props }) => props.children === failure)).toBeDefined();
      expect(restart().props.disabled).toBe(false);
      await act(async () => restart().props.onClick());
      expect(staged.clearOtaProgress).toHaveBeenCalledTimes(1);
    },
  );
}
