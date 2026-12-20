// Selected only by web/vite.config.ts for standalone web and desktop.
// The remake endpoint serves byte ranges from examples/*/final.mp4.
export const streamPreviews = true;

export const neonRain = {
  poster: '/stills/neon-rain.webp', // Rainbow: neutral placeholder; the sample films are not shipped
  video: '/api/remake/sample-media/sample-neon-rain/video',
};

export const cyberChangan = {
  poster: '/stills/cyber-changan.webp',
  video: '/api/remake/sample-media/sample-cyber-changan/video',
};
