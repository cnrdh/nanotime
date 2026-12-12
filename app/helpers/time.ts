const datetimeFmt = (
  locale: Intl.LocalesArgument,
  timeZone: Temporal.TimeZoneLike,
) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "full",
    timeStyle: undefined,
    timeZone,
  });
