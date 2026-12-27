import axios from "axios";

const BASE_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

export const api = axios.create({
  baseURL: BASE_URL,
  withCredentials: true,
});

api.interceptors.response.use(
  (res) => res,
  (err) => {
    const skipAuthRedirect = Boolean(err.config?.skipAuthRedirect);
    const onAuthPage =
      window.location.pathname === "/login" ||
      window.location.pathname === "/register";

    if (err.response?.status === 401 && !skipAuthRedirect && !onAuthPage) {
      window.location.href = "/login";
    }
    return Promise.reject(err);
  }
);

// ── Auth ──────────────────────────────────────────────────────────────────────
export const authAPI = {
  register: (data) => api.post("/auth/register", data, { skipAuthRedirect: true }),
  login:    (data) => api.post("/auth/login", data, { skipAuthRedirect: true }),
  logout:   ()     => api.post("/auth/logout", {}, { skipAuthRedirect: true }),
};

// ── Merchant ──────────────────────────────────────────────────────────────────
export const merchantAPI = {
  getMe:     (config) => api.get("/merchants/me", config),
  updateMe:  (data)   => api.patch("/merchants/me", data),
  rotateKey: ()       => api.post("/merchants/me/rotate-key"),
};

// ── Stats (JWT) ───────────────────────────────────────────────────────────────
export const statsAPI = {
  get: () => api.get("/merchants/me/stats"),
};

// ── Payment Intents (JWT — dashboard only) ────────────────────────────────────
export const paymentAPI = {
  list: (params) => api.get("/merchants/me/payment-intents", { params }),
  get:  (id)     => api.get(`/merchants/me/payment-intents/${id}`),
};

// ── Transactions (JWT — dashboard only) ──────────────────────────────────────
export const transactionAPI = {
  get: (id) => api.get(`/merchants/me/transactions/${id}`),
};

// ── Webhooks (JWT — dashboard only) ──────────────────────────────────────────
export const webhookAPI = {
  list: (params) => api.get("/merchants/me/webhooks", { params }),
};
