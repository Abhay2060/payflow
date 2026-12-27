const AUTH_COOKIE_NAME = process.env.AUTH_COOKIE_NAME || "token";

const parseCookies = (cookieHeader) => {
  if (!cookieHeader || typeof cookieHeader !== "string") return {};

  return cookieHeader.split(";").reduce((cookies, pair) => {
    const separatorIdx = pair.indexOf("=");
    if (separatorIdx === -1) return cookies;

    const name = pair.slice(0, separatorIdx).trim();
    if (!name) return cookies;

    const rawValue = pair.slice(separatorIdx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
    return cookies;
  }, {});
};

const getCookieBaseOptions = () => {
  const isProduction = process.env.NODE_ENV === "production";
  const rawSameSite = (process.env.COOKIE_SAME_SITE || "").toLowerCase();
  const validSameSite = ["lax", "strict", "none"];
  const sameSite = validSameSite.includes(rawSameSite)
    ? rawSameSite
    : isProduction
      ? "none"
      : "lax";
  const secure =
    process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE === "true"
      : isProduction || sameSite === "none";

  return {
    httpOnly: true,
    secure,
    sameSite,
    path: "/",
  };
};

const getAuthCookieOptions = () => ({
  ...getCookieBaseOptions(),
  maxAge: 7 * 24 * 60 * 60 * 1000,
});

const getClearCookieOptions = () => getCookieBaseOptions();

module.exports = {
  AUTH_COOKIE_NAME,
  parseCookies,
  getAuthCookieOptions,
  getClearCookieOptions,
};
