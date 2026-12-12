// function reduceZDTsToDurations(zdtStrings) {
//   const zdts = zdtStrings.map((str) => Temporal.ZonedDateTime.from(str));

//   if (zdts.length === 0) {
//     return [];
//   }

//   const first = zdts[0];
//   const result = zdts.map((zdt, index) => {
//     let sincePrevious;
//     if (index === 0) {
//       sincePrevious = Temporal.Duration.from({ seconds: 0 });
//     } else {
//       const prev = zdts[index - 1];
//       sincePrevious = prev.until(zdt);
//     }

//     const sinceFirst = first.until(zdt);

//     // Return as strings in ISO 8601 duration format for readability
//     return {
//       sincePrevious: sincePrevious.toString(),
//       sinceFirst: sinceFirst.toString(),
//     };
//   });

//   return result;
// }
