import type { KeyboardEvent } from "react";

export function sendOnEnter(event: KeyboardEvent, send?: () => void, plainEnter = false) {
  if (!send || event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
  if (!event.ctrlKey && !plainEnter) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) send();
}
