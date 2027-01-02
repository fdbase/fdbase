import { useCallback, useEffect, useState } from 'react';
import {
  UI_FONT_SIZE_DEFAULT,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  applyUiFontSize,
  isDefaultUiFontSize,
  readStoredUiFontSize,
  resetUiFontSize as resetStoredUiFontSize,
  setUiFontSize as setStoredUiFontSize,
  subscribeUiFontSize,
} from '../lib/uiFontSize';

export function useUiFontSize() {
  const [uiFontSize, setUiFontSizeState] = useState<number>(() =>
    readStoredUiFontSize(),
  );

  useEffect(() => {
    applyUiFontSize(uiFontSize);
  }, [uiFontSize]);

  useEffect(() => {
    return subscribeUiFontSize((nextSize) => {
      setUiFontSizeState(nextSize);
    });
  }, []);

  const setUiFontSize = useCallback((next: number) => {
    const applied = setStoredUiFontSize(next);
    setUiFontSizeState(applied);
  }, []);

  const resetUiFontSize = useCallback(() => {
    const applied = resetStoredUiFontSize();
    setUiFontSizeState(applied);
  }, []);

  return {
    uiFontSize,
    setUiFontSize,
    resetUiFontSize,
    isDefault: isDefaultUiFontSize(uiFontSize),
    min: UI_FONT_SIZE_MIN,
    max: UI_FONT_SIZE_MAX,
    defaultSize: UI_FONT_SIZE_DEFAULT,
  };
}
