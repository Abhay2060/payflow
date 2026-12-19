const parsePositiveInteger = (value, name, defaultValue) => {
  if (value === undefined) return defaultValue;

  const text = String(value);
  if (!/^\d+$/.test(text)) {
    const err = new Error(`${name} must be a positive integer`);
    err.status = 400;
    throw err;
  }

  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    const err = new Error(`${name} must be a positive integer`);
    err.status = 400;
    throw err;
  }

  return parsed;
};

const getPagination = ({ page, limit }, { defaultLimit = 20, maxLimit = 100 } = {}) => {
  const safePage = parsePositiveInteger(page, "page", 1);
  const requestedLimit = parsePositiveInteger(limit, "limit", defaultLimit);
  const safeLimit = Math.min(requestedLimit, maxLimit);
  const offset = (safePage - 1) * safeLimit;

  if (!Number.isSafeInteger(offset)) {
    const err = new Error("page is too large");
    err.status = 400;
    throw err;
  }

  return { page: safePage, limit: safeLimit, offset };
};

module.exports = { getPagination };
