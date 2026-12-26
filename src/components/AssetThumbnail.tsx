import { useEffect, useRef } from "react";

export function AssetThumbnail({ png, size = 34 }: { png: number[]; size?: number }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const image = ref.current!;
    const url = URL.createObjectURL(new Blob([Uint8Array.from(png)], { type: "image/png" }));
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [png]);
  return <img ref={ref} width={size} height={size} alt="" loading="lazy" decoding="async" />;
}
