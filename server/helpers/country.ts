export const countryFromIoc = (c3: string) => {
  try {
    switch (c3.toUpperCase()) {
      case "DEN":
        return "DK";
      case "SWE":
        return "SE";
      case "SUI":
        return "CH";
      default:
        return c3.substring(0, 2);
    }
  } catch (_e) {
    console.error("Unknown country code", c3);
  }
  return "";
};
