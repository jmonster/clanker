// Expo derives these names from the resolved app config, including branding and variant.
export function expoIosProject(entries: readonly string[]) {
  const workspaces = entries.filter(
    (name) =>
      name.endsWith(".xcworkspace") &&
      entries.includes(name.replace(/\.xcworkspace$/, ".xcodeproj")),
  );
  const workspace = workspaces[0];
  if (!workspace || workspaces.length !== 1) return null;
  const scheme = workspace.slice(0, -".xcworkspace".length);
  return { workspace, scheme, product: `${scheme}.app` };
}
