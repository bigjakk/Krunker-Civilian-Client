// Krunker opens its saved mic by exact deviceId and swallows the error, so a mic that's gone leaves voice chat dead.

import { savedConsole as _console } from './saved-console';

export function installMicFallback(): void {
  const media = navigator.mediaDevices;
  if (!media) return;
  const getUserMedia = media.getUserMedia.bind(media);
  media.getUserMedia = async (constraints?: MediaStreamConstraints): Promise<MediaStream> => {
    try {
      return await getUserMedia(constraints);
    } catch (err) {
      const audio = constraints?.audio;
      if (!(err instanceof OverconstrainedError) || err.constraint !== 'deviceId' || typeof audio !== 'object' || !audio?.deviceId) throw err;
      _console.log('[KCC] Saved mic not found, retrying with the default mic');
      const { deviceId: _deviceId, ...fallback } = audio;
      return getUserMedia({ ...constraints, audio: fallback });
    }
  };
}
