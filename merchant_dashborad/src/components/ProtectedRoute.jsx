// No longer used — route protection is handled directly in App.jsx
// Kept to avoid import errors if referenced anywhere
import { Navigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { LoadingSpinner } from "./ui";

const ProtectedRoute = ({ children }) => {
  const { merchant, authLoading } = useAuth();
  if (authLoading) return <LoadingSpinner />;
  if (!merchant) return <Navigate to="/login" replace />;
  return children;
};

export default ProtectedRoute;
