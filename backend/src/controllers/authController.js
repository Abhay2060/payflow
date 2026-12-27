const authService = require("../services/authService");
const {
  AUTH_COOKIE_NAME,
  getAuthCookieOptions,
  getClearCookieOptions,
} = require("../utils/cookies");

const register = async (req, res, next) => {
  try {
    const { name, email, password } = req.body;

    const errors = [];
    if (typeof name !== "string" || name.trim().length === 0) errors.push("name must be a non-empty string");
    if (typeof email !== "string" || !email.trim()) errors.push("email must be a non-empty string");
    else if (!/^\S+@\S+\.\S+$/.test(email)) errors.push("email must be valid");
    if (typeof password !== "string") errors.push("password must be a string");
    else if (password.length < 8) errors.push("password must be at least 8 characters");

    if (errors.length > 0) return res.status(400).json({ error: errors.join(", ") });

    const result = await authService.register({ name, email, password });

    res.status(201).json({
      message: "Registration successful. Save your API key — it will not be shown again.",
      ...result,
    });
  } catch (error) {
    next(error);
  }
};

const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password) {
      return res.status(400).json({ error: "email and password must be non-empty strings" });
    }
    const { token, merchant } = await authService.login({ email, password });
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    res.status(200).json({ merchant });
  } catch (error) {
    next(error);
  }
};

const logout = (req, res) => {
  res.clearCookie(AUTH_COOKIE_NAME, getClearCookieOptions());
  res.status(200).json({ message: "Logged out successfully" });
};

module.exports = { register, login, logout };
