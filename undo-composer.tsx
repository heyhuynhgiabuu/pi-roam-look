import type { SessionComposerHandle, SessionComposerProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, useCallback, useEffect, useRef } from "react";
import { consumePendingPrefill } from "./undo-state.ts";

/**
 * Wraps `SessionComposer` to pre-fill an undone user prompt right after `setMain` switches conversations,
 * while strictly forwarding React 19 `props.ref` (including callback cleanup functions) so `SessionFrame`'s
 * `quote`, `attach`, and `pickModel` stay wired.
 */
export function composerWithUndoPrefill(
	BuiltIn: ComponentType<SessionComposerProps>,
): ComponentType<SessionComposerProps> {
	return function UndoPrefillComposer(props: SessionComposerProps) {
		const { session, conversation, ref: outerRef } = props;
		const innerRef = useRef<SessionComposerHandle | null>(null);
		const latestTarget = useRef({ session, conversation });
		latestTarget.current = { session, conversation };

		const applyPrefillIfReady = useCallback(() => {
			const handle = innerRef.current;
			if (handle === null) return;
			const { session: currentSession, conversation: currentConversation } = latestTarget.current;
			const text = consumePendingPrefill(currentSession, currentConversation);
			if (text !== undefined && text.trim().length > 0) {
				handle.fill(text);
			}
		}, []);

		const mergedRef = useCallback(
			(handle: SessionComposerHandle | null) => {
				innerRef.current = handle;
				if (handle !== null) applyPrefillIfReady();
				if (typeof outerRef === "function") {
					const cleanup = outerRef(handle);
					if (typeof cleanup === "function") {
						return () => {
							innerRef.current = null;
							cleanup();
						};
					}
					return undefined;
				}
				if (outerRef !== undefined && outerRef !== null) {
					outerRef.current = handle;
				}
				return undefined;
			},
			[outerRef, applyPrefillIfReady],
		);

		useEffect(() => {
			applyPrefillIfReady();
		}, [session, conversation, applyPrefillIfReady]);

		return <BuiltIn {...props} ref={mergedRef} />;
	};
}
