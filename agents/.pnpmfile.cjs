const readPackage = (manifest) => {
  if (manifest.name !== "prettier-plugin-organize-imports") return manifest;

  // WARNING: TypeScript 7 has no JS language service API, so the organize imports plugin runs on TypeScript 6.
  delete manifest.peerDependencies.typescript;
  manifest.dependencies = { ...manifest.dependencies, typescript: "^6.0.3" };

  return manifest;
};

module.exports = { hooks: { readPackage } };
