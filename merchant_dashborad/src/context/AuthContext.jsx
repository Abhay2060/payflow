import { createContext, useContext, useState, useCallback, useEffect } from "react";
import { authAPI, merchantAPI } from "../api/client";

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [merchant, setMerchant] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);

  useEffect(() => {
    let active = true;

    const hydrateSession = async () => {
      try {
        const res = await merchantAPI.getMe({ skipAuthRedirect: true });
        if (active) setMerchant(res.data.merchant);
      } catch {
        if (active) setMerchant(null);
      } finally {
        if (active) setAuthLoading(false);
      }
    };

    hydrateSession();
    return () => {
      active = false;
    };
  }, []);

  const login = useCallback(async (email, password) => {
    const res = await authAPI.login({ email, password });
    setMerchant(res.data.merchant);
    return res.data;
  }, []);

  const logout = useCallback(async () => {
    try {
      await authAPI.logout();
    } finally {
      setMerchant(null);
    }
  }, []);

  const updateMerchant = useCallback((updates) => {
    setMerchant((prev) => (prev ? { ...prev, ...updates } : prev));
  }, []);

  return (
    <AuthContext.Provider value={{ merchant, authLoading, login, logout, updateMerchant, isLoggedIn: !!merchant }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
};
