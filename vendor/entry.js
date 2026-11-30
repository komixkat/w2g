/* Only what w2g needs from mediabunny, so the bundle stays small.
   The AC-3/E-AC-3 decoder (a WebAssembly build of FFmpeg's, ~300 KB gzipped)
   is a separate chunk that is downloaded only when a file needs it. */
export { Input, BlobSource, AudioSampleSink, MATROSKA, WEBM, MP4, QTFF, MPEG_TS } from 'mediabunny';

export const loadAc3 = async () => {
  const { registerAc3Decoder } = await import('@mediabunny/ac3');
  registerAc3Decoder();
};
