// Cities asked on Google Maps when a state's lender directories have nothing new (largest lending markets first).
const t = (s) => s.split('|');
// Miami is left out: lenders based in Miami-Dade are on the block list.
export const CITIES = {
  AL: t('Birmingham|Huntsville|Mobile|Montgomery'), AK: t('Anchorage'), AZ: t('Phoenix|Scottsdale|Tucson|Mesa|Tempe'),
  AR: t('Little Rock|Fayetteville'), CA: t('Los Angeles|San Diego|Irvine|San Francisco|San Jose|Sacramento|Oakland|Newport Beach|Pasadena|Fresno|Riverside|Long Beach'),
  CO: t('Denver|Colorado Springs|Boulder|Fort Collins'), CT: t('Stamford|Hartford|New Haven|Greenwich'), DE: t('Wilmington|Dover'),
  DC: t('Washington'), FL: t('Fort Lauderdale|Orlando|Tampa|Jacksonville|Boca Raton|West Palm Beach|St. Petersburg|Sarasota|Naples'),
  GA: t('Atlanta|Alpharetta|Savannah|Augusta|Marietta'), HI: t('Honolulu'), ID: t('Boise|Meridian'), IL: t('Chicago|Naperville|Schaumburg|Skokie'),
  IN: t('Indianapolis|Fort Wayne|Carmel'), IA: t('Des Moines|Cedar Rapids'), KS: t('Overland Park|Wichita'), KY: t('Louisville|Lexington'),
  LA: t('New Orleans|Baton Rouge|Metairie'), ME: t('Portland'), MD: t('Baltimore|Bethesda|Rockville|Columbia'), MA: t('Boston|Newton|Worcester|Quincy'),
  MI: t('Detroit|Grand Rapids|Troy|Ann Arbor'), MN: t('Minneapolis|St. Paul|Edina'), MS: t('Jackson|Gulfport'), MO: t('Kansas City|St. Louis|Springfield'),
  MT: t('Billings|Bozeman'), NE: t('Omaha|Lincoln'), NV: t('Las Vegas|Henderson|Reno'), NH: t('Manchester|Nashua'),
  NJ: t('Newark|Jersey City|Hackensack|Cherry Hill|Edison'), NM: t('Albuquerque|Santa Fe'), NY: t('New York|Brooklyn|Great Neck|White Plains|Buffalo|Rochester|Albany'),
  NC: t('Charlotte|Raleigh|Greensboro|Durham|Wilmington'), ND: t('Fargo'), OH: t('Columbus|Cleveland|Cincinnati|Dayton|Akron'), OK: t('Oklahoma City|Tulsa'),
  OR: t('Portland|Bend|Salem'), PA: t('Philadelphia|Pittsburgh|King of Prussia|Allentown'), RI: t('Providence'), SC: t('Charleston|Greenville|Columbia'),
  SD: t('Sioux Falls'), TN: t('Nashville|Memphis|Knoxville|Chattanooga|Franklin'), TX: t('Houston|Dallas|Austin|San Antonio|Fort Worth|Plano|Frisco|El Paso'),
  UT: t('Salt Lake City|Lehi|Provo'), VT: t('Burlington'), VA: t('Richmond|Virginia Beach|Arlington|Fairfax'), WA: t('Seattle|Bellevue|Tacoma|Spokane'),
  WV: t('Charleston'), WI: t('Milwaukee|Madison'), WY: t('Cheyenne'),
};
