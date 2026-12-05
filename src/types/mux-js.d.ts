declare module "mux.js" {
  export const mp4: { Transmuxer: new (options: { keepOriginalTimestamps: true }) => unknown };
}
