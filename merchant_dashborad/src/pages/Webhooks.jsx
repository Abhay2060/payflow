import { Fragment, useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { webhookAPI } from "../api/client";
import {
  PageHeader, StatusBadge, LoadingSpinner, ErrorAlert,
  EmptyState, Pagination, CopyButton, formatAmount, formatDate, truncate,
} from "../components/ui";

const EVENT_META = {
  "payment.succeeded": { label: "Payment Succeeded", badgeClass: "badge-success" },
  "payment.failed":    { label: "Payment Failed",    badgeClass: "badge-error" },
  "refund.succeeded":  { label: "Refund Succeeded",  badgeClass: "badge-info" },
};

const getEventMeta = (eventType) =>
  EVENT_META[eventType] || { label: eventType, badgeClass: "badge-ghost" };

const parsePayload = (payload) => {
  if (!payload) return null;
  if (typeof payload === "object") return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
};

const getDeliveryExplanation = (delivery) => {
  if (delivery.status === "delivered") {
    return delivery.responseStatus
      ? `Your server received and confirmed this notification (HTTP ${delivery.responseStatus}).`
      : "Your server received and confirmed this notification.";
  }
  if (delivery.status === "pending") {
    return "Delivery is currently in progress.";
  }
  if (delivery.responseStatus) {
    return `Your server returned HTTP ${delivery.responseStatus} instead of a 2xx success status.`;
  }
  return "Could not reach your server (request timed out or network error).";
};

const Webhooks = () => {
  const [deliveries, setDeliveries] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, totalPages: 1 });
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(null);
  const [showRawFor, setShowRawFor] = useState({});

  const load = async (page = 1) => {
    setLoading(true);
    setError("");
    try {
      const params = { page, limit: 15 };
      if (filter) params.status = filter;
      const res = await webhookAPI.list(params);
      setDeliveries(res.data.data || []);
      setPagination(res.data.pagination);
    } catch (err) {
      setError(err.response?.data?.error || "Failed to load webhooks");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(1); }, [filter]);

  const toggleRaw = (id) => {
    setShowRawFor((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div>
      <PageHeader title="Webhook Deliveries" subtitle="Outgoing payment notifications sent to your server" />

      <div className="flex gap-3 mb-4">
        {["", "delivered", "failed", "pending"].map((s) => (
          <button
            key={s}
            className={`btn btn-sm ${filter === s ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setFilter(s)}
          >
            {s ? s.charAt(0).toUpperCase() + s.slice(1) : "All"}
          </button>
        ))}
      </div>

      {error && <ErrorAlert message={error} />}

      {loading ? (
        <LoadingSpinner />
      ) : deliveries.length === 0 ? (
        <EmptyState message="No webhook deliveries yet. Complete a payment to see deliveries here." />
      ) : (
        <div className="card bg-base-100 shadow overflow-x-auto">
          <table className="table table-sm">
            <thead>
              <tr>
                <th>Event</th>
                <th>Destination</th>
                <th>Status</th>
                <th>Server Reply</th>
                <th>Attempt</th>
                <th>Time</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((d) => {
                const eventMeta = getEventMeta(d.eventType);
                const payload = parsePayload(d.requestPayload);
                const paymentData = payload?.data;
                const paymentId = d.paymentIntentId || paymentData?.id;
                const showRaw = Boolean(showRawFor[d.id]);
                const rawJson = payload
                  ? JSON.stringify(payload, null, 2)
                  : String(d.requestPayload || "");

                return (
                  <Fragment key={d.id}>
                    <tr
                      className="hover cursor-pointer"
                      onClick={() => setExpanded(expanded === d.id ? null : d.id)}
                    >
                      <td>
                        <span className={`badge badge-soft badge-sm font-medium ${eventMeta.badgeClass}`}>
                          {eventMeta.label}
                        </span>
                      </td>
                      <td className="font-mono text-xs">{truncate(d.url, 30)}</td>
                      <td><StatusBadge status={d.status} /></td>
                      <td>
                        {d.responseStatus ? (
                          <span className={`badge badge-sm ${d.responseStatus < 300 ? "badge-success" : "badge-error"}`}>
                            HTTP {d.responseStatus}
                          </span>
                        ) : "—"}
                      </td>
                      <td className="text-center">{d.attemptNumber}</td>
                      <td className="text-xs text-base-content/60">{formatDate(d.createdAt)}</td>
                      <td>{expanded === d.id ? "▲" : "▼"}</td>
                    </tr>

                    {expanded === d.id && (
                      <tr>
                        <td colSpan={7} className="bg-base-200 p-4">
                          <div className="bg-base-100 rounded-lg p-4 space-y-4">
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div>
                                <div className="text-sm font-semibold">
                                  {eventMeta.label}
                                </div>
                                <p className="text-xs text-base-content/70 mt-1">
                                  {getDeliveryExplanation(d)}
                                </p>
                              </div>

                              <div className="flex items-center gap-2">
                                {paymentId && (
                                  <Link
                                    to={`/intent/${paymentId}`}
                                    className="btn btn-xs btn-outline btn-primary"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    View Payment →
                                  </Link>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleRaw(d.id);
                                  }}
                                >
                                  {showRaw ? "Hide raw JSON" : "Show raw JSON"}
                                </button>
                              </div>
                            </div>

                            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs border-t border-base-200 pt-3">
                              <div>
                                <div className="text-base-content/60">Amount</div>
                                <div className="font-medium mt-0.5">
                                  {paymentData?.amount != null
                                    ? formatAmount(paymentData.amount, paymentData.currency || "INR")
                                    : "—"}
                                </div>
                              </div>
                              <div>
                                <div className="text-base-content/60">Payment Status</div>
                                <div className="mt-0.5">
                                  {paymentData?.status ? <StatusBadge status={paymentData.status} /> : "—"}
                                </div>
                              </div>
                              <div>
                                <div className="text-base-content/60">
                                  {d.deliveredAt ? "Delivered At" : "Sent At"}
                                </div>
                                <div className="font-medium mt-0.5">
                                  {formatDate(d.deliveredAt || d.createdAt)}
                                </div>
                              </div>
                              <div>
                                <div className="text-base-content/60">
                                  {paymentData?.failureCode ? "Failure Reason" : "Destination URL"}
                                </div>
                                <div className="font-medium mt-0.5 break-all">
                                  {paymentData?.failureCode || d.url}
                                </div>
                              </div>
                            </div>

                            {showRaw && (
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 border-t border-base-200 pt-3">
                                <div>
                                  <div className="flex items-center justify-between mb-1">
                                    <span className="text-xs font-medium text-base-content/60">
                                      Request Payload (Developer JSON)
                                    </span>
                                    <CopyButton text={rawJson} />
                                  </div>
                                  <pre className="text-xs bg-base-200 p-3 rounded overflow-auto max-h-48">
                                    {rawJson}
                                  </pre>
                                </div>
                                {d.responseBody && (
                                  <div>
                                    <div className="flex items-center justify-between mb-1">
                                      <span className="text-xs font-medium text-base-content/60">
                                        Response Body
                                      </span>
                                      <CopyButton text={d.responseBody} />
                                    </div>
                                    <pre className="text-xs bg-base-200 p-3 rounded overflow-auto max-h-48">
                                      {d.responseBody}
                                    </pre>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>

          <div className="p-4">
            <Pagination
              page={pagination.page}
              totalPages={pagination.totalPages}
              onPageChange={(p) => load(p)}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default Webhooks;
