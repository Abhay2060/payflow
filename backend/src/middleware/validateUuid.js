const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validateUuidParam = (paramName = "id") => (req, res, next) => {
  if (!UUID_PATTERN.test(req.params[paramName] || "")) {
    return res.status(400).json({ error: `${paramName} must be a valid UUID` });
  }
  next();
};

module.exports = { UUID_PATTERN, validateUuidParam };
