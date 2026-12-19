const parseDateFilter = (value, name) => {
  if (value === undefined || value === "") return null;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    const err = new Error(`${name} must be a valid date`);
    err.status = 400;
    throw err;
  }
  return date;
};

const getDateRange = (fromValue, toValue) => {
  const fromDate = parseDateFilter(fromValue, "from_date");
  const toDate = parseDateFilter(toValue, "to_date");

  if (fromDate && toDate && fromDate > toDate) {
    const err = new Error("from_date must be before or equal to to_date");
    err.status = 400;
    throw err;
  }

  return { fromDate, toDate };
};

module.exports = { getDateRange };
