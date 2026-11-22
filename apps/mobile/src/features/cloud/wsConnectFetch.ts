export const fetchWsConnect: typeof globalThis.fetch = async (input, options) => {
  // Native XMLHttpRequest fetch does not honor the redirect policy.
  const { fetch } = await import("expo/fetch");
  return fetch(input instanceof URL ? input.href : input, options);
};
