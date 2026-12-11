export type City = { name: string; country: string; lng: number; lat: number };

type CityCollection = {
  features: {
    geometry: { coordinates: [number, number] };
    properties: { name: string; country: string };
  }[];
};

/** Loads the cities of a GeoJSON FeatureCollection of points. */
export const loadCities = async (url: string): Promise<City[]> => {
  const collection = (await (await fetch(url)).json()) as CityCollection;
  return collection.features.map(({ geometry, properties }) => ({
    ...properties,
    lng: geometry.coordinates[0],
    lat: geometry.coordinates[1],
  }));
};
