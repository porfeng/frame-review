import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { ImageOff, RotateCw } from 'lucide-react';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt' | 'onError'> & {
  src: string;
  alt: string;
  fallbackLabel?: string;
};

/** Image with instant cached display and a visible retry path on load failure. */
export function AssetImage({ src, alt, fallbackLabel, className = '', loading = 'lazy', ...rest }: Props) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed) {
    return (
      <span className={`image-fallback ${className}`.trim()}>
        <ImageOff size={20} aria-hidden="true" />
        <span>{fallbackLabel ?? '图片加载失败'}</span>
        {alt && <span className="sr-only">{alt}</span>}
        <button
          type="button"
          aria-label="重新加载图片"
          onClick={(event) => {
            event.stopPropagation();
            setFailed(false);
            setAttempt((value) => value + 1);
          }}
        >
          <RotateCw size={13} aria-hidden="true" />
          重试
        </button>
      </span>
    );
  }

  const url = attempt ? `${src}${src.includes('?') ? '&' : '?'}retry=${attempt}` : src;
  return (
    <img
      {...rest}
      className={`asset-img ${className}`.trim()}
      src={url}
      alt={alt}
      loading={loading}
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}
