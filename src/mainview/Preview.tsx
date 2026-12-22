import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { PreviewInfo } from "../shared/types";

// Só um player toca por vez: cada um tocando é um ffmpeg convertendo.
let playingNow: HTMLVideoElement | null = null;

/** Player pequeno e sem som do card: um clique toca ou pausa. */
export function Preview({ path, title }: { path: string; title: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [info, setInfo] = useState<PreviewInfo | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState<number | null>(null); // null = ainda não tocou

  useEffect(() => {
    let alive = true;
    api
      .previewFor(path)
      .then((p) => alive && setInfo(p))
      .catch(() => {}); // sem prévia: fica o quadro vazio
    return () => {
      alive = false;
    };
  }, [path]);

  // Ao sair da lista, solta o vídeo (senão o webview segue pedindo segmentos).
  useEffect(() => {
    const v = ref.current;
    return () => {
      if (!v) return;
      if (playingNow === v) playingNow = null;
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [info]);

  function toggle(): void {
    const v = ref.current;
    if (!v) return;
    if (!v.paused) return v.pause();
    if (playingNow !== v) playingNow?.pause();
    playingNow = v;
    void v.play().catch(() => setPlaying(false));
  }

  return (
    <div className="preview">
      {info && (
        <>
          <video
            ref={ref}
            src={info.stream}
            poster={info.poster}
            preload="none"
            muted
            playsInline
            title={title}
            onClick={toggle}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          />
          {!playing && <span className="preview-play">▶</span>}
          {time !== null && (
            <input
              type="range"
              min={0}
              max={info.durationSec}
              step={1}
              value={time}
              onChange={(e) => {
                const sec = Number(e.target.value);
                setTime(sec);
                if (ref.current) ref.current.currentTime = sec;
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
