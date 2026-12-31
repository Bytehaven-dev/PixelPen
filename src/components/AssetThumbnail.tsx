import { memo, useEffect, useRef } from "react";

export const AssetThumbnail = memo(function AssetThumbnail({ png, size = 34 }: { png: Uint8Array | number[]; size?: number }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const image = ref.current!;
    const bytes = png instanceof Uint8Array
      ? new Uint8Array(png.buffer as ArrayBuffer, png.byteOffset, png.byteLength)
      : Uint8Array.from(png);
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [png]);
  return <img ref={ref} width={size} height={size} alt="" loading="lazy" decoding="async" />;
});
