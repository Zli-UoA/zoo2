export function createVolumeMeter(
  stream: MediaStream,
  onVolume: (isSpeaking: boolean, level: number) => void,
): () => void {
  try {
    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return () => {};

    const audioContext = new AudioContextClass();
    if (audioContext.state === "suspended") {
      void audioContext.resume().catch(() => {});
    }

    const source = audioContext.createMediaStreamSource(stream);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    let active = true;

    const intervalId = window.setInterval(() => {
      if (!active) return;
      analyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        sum += dataArray[i];
      }
      const avg = sum / dataArray.length;
      onVolume(avg > 18, Math.min(100, Math.round(avg)));
    }, 200);

    return () => {
      active = false;
      window.clearInterval(intervalId);
      try {
        source.disconnect();
        analyser.disconnect();
        audioContext.close().catch(() => {});
      } catch {}
    };
  } catch {
    return () => {};
  }
}
