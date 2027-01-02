import { useCallback, useEffect, useState } from 'react';
import {
  UI_FONT_PRESET_DEFAULT,
  UI_FONT_PRESET_OPTIONS,
  type UiFontPreset,
  applyUiFontPreset,
  isDefaultUiFontPreset,
  readStoredUiFontPreset,
  resetUiFontPreset as resetStoredUiFontPreset,
  setUiFontPreset as setStoredUiFontPreset,
  subscribeUiFontPreset,
} from '../lib/uiFontPreset';

export function useUiFontPreset() {
  const [uiFontPreset, setUiFontPresetState] = useState<UiFontPreset>(() =>
    readStoredUiFontPreset(),
  );

  useEffect(() => {
    applyUiFontPreset(uiFontPreset);
  }, [uiFontPreset]);

  useEffect(() => {
    return subscribeUiFontPreset((nextPreset) => {
      setUiFontPresetState(nextPreset);
    });
  }, []);

  const setUiFontPreset = useCallback((next: UiFontPreset) => {
    const applied = setStoredUiFontPreset(next);
    setUiFontPresetState(applied);
  }, []);

  const resetUiFontPreset = useCallback(() => {
    const applied = resetStoredUiFontPreset();
    setUiFontPresetState(applied);
  }, []);

  return {
    uiFontPreset,
    setUiFontPreset,
    resetUiFontPreset,
    isDefault: isDefaultUiFontPreset(uiFontPreset),
    defaultPreset: UI_FONT_PRESET_DEFAULT,
    options: UI_FONT_PRESET_OPTIONS,
  };
}
