import { useCallback, useRef, useState } from 'react';

const ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/avif';

export default function Dropzone({ onFile, disabled }) {
  const inputRef = useRef(null);
  const [isOver, setIsOver] = useState(false);
  // dragenter/dragleave fire for child elements too; count them to avoid flicker.
  const dragDepth = useRef(0);

  const handleDrop = useCallback(
    (event) => {
      event.preventDefault();
      dragDepth.current = 0;
      setIsOver(false);
      if (disabled) return;
      const file = event.dataTransfer.files?.[0];
      if (file) onFile(file);
    },
    [disabled, onFile],
  );

  const openPicker = () => {
    if (!disabled) inputRef.current?.click();
  };

  return (
    <div
      className={`dropzone${isOver ? ' dropzone--over' : ''}${disabled ? ' dropzone--disabled' : ''}`}
      onDragEnter={(event) => {
        event.preventDefault();
        dragDepth.current += 1;
        if (!disabled) setIsOver(true);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={(event) => {
        event.preventDefault();
        dragDepth.current -= 1;
        if (dragDepth.current <= 0) setIsOver(false);
      }}
      onDrop={handleDrop}
      onClick={openPicker}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openPicker();
        }
      }}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      aria-label="Upload an image: drop a file here or press Enter to browse"
    >
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        hidden
        // input.click() dispatches a bubbling click that would re-enter the
        // wrapper's onClick and reopen the picker forever.
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onFile(file);
          // Reset so picking the same file twice still fires onChange.
          event.target.value = '';
        }}
      />

      <svg className="dropzone__icon" viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>

      <p className="dropzone__title">
        {isOver ? 'Drop to upload' : 'Drag an image here'}
      </p>
      <p className="dropzone__hint">or click to browse · JPEG, PNG, WebP, GIF, AVIF · max 10MB</p>
    </div>
  );
}
