export const extractUtcTimeParts = (time: Date, num?: number) => {
  time = new Date(time);
  const parts = [
    time.getUTCFullYear(),
    1 + time.getUTCMonth(),
    time.getUTCDate(),
    time.getUTCHours(),
    time.getUTCMinutes(),
    time.getUTCSeconds(),
    time.getUTCMilliseconds(),
  ];
  return num && num < 1 ? parts : parts.slice(0, num);
};
