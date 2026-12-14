import { useLayoutEffect, useRef } from "react";
import "./composer.css";

export const MAX_MESSAGE_LENGTH = 4_000;

export function Composer({
  value,
  onChange,
  onSend,
  disabled = false,
  sendDisabled = false,
  label = "Your message",
  action = "Send",
  testId = "turn-submit",
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  disabled?: boolean;
  sendDisabled?: boolean;
  label?: string;
  action?: string;
  testId?: string;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (globalThis.CSS?.supports("field-sizing", "content") || !field.current)
      return;
    const area = field.current;
    area.style.blockSize = "auto";
    area.style.blockSize = `${area.scrollHeight}px`;
  }, [value]);

  const blocked =
    disabled ||
    sendDisabled ||
    !value.trim() ||
    value.trim().length > MAX_MESSAGE_LENGTH;
  return (
    <form
      className="learning-composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) onSend();
      }}
    >
      <textarea
        ref={field}
        rows={1}
        aria-label={label}
        placeholder="Ask a question or describe what you want to learn"
        maxLength={MAX_MESSAGE_LENGTH}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.ctrlKey || event.metaKey) &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            if (!blocked) onSend();
          }
        }}
      />
      <button type="submit" disabled={blocked} data-testid={testId}>
        {action}
      </button>
    </form>
  );
}
