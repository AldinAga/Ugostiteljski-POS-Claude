import { useState, useCallback } from 'react';

export function useTouch() {
  const [isPressed, setIsPressed] = useState(false);

  const handlers = {
    onTouchStart: useCallback(() => setIsPressed(true), []),
    onTouchEnd: useCallback(() => setIsPressed(false), []),
    onTouchCancel: useCallback(() => setIsPressed(false), []),
  };

  return { isPressed, handlers };
}
