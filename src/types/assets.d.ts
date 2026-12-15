/**
 * An SVG imported from code. Bun's bundler copies the file into the build under a hashed
 * name and the import gives the URL it is served at.
 */
declare module "*.svg" {
  const url: string;
  export default url;
}
