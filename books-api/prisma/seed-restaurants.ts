import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { z } from 'zod';
import { PrismaClient } from '../src/generated/prisma/client.js';

const restaurantSchema = z.object({
  tatPlaceId: z.string().min(1).max(24),
  nameTh: z.string().min(1).max(150),
  nameEn: z.string().max(150).nullable(),
  address: z.string().max(250).nullable(),
  postcode: z.string().max(5).nullable(),
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  phone: z.string().max(150).nullable(),
  email: z.string().max(200).nullable(),
  website: z.string().max(255).nullable(),
  facebook: z.string().max(255).nullable(),
  highlight: z.string().max(255).nullable(),
  recommendFood: z.string().nullable(),
  openingNote: z.string().nullable(),
  acceptsCredit: z.boolean(),
  acceptsCash: z.boolean(),
  region: z.string().min(1).max(50),
  province: z.string().min(1).max(100),
  district: z.string().min(1).max(100),
  foodTypes: z.array(z.string().min(1).max(60)),
  michelinAwards: z
    .array(
      z.object({
        year: z.number().int().min(-32768).max(32767),
        level: z.string().max(20).nullable(),
      }),
    )
    .default([]),
});

function lookupId(ids: ReadonlyMap<string, number>, key: string, table: string) {
  const id = ids.get(key);
  if (id === undefined) {
    throw new Error(`Could not find ${table} row for ${key}`);
  }
  return id;
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error('ต้องกำหนด DATABASE_URL');

const file = await readFile(
  process.argv[2] ?? new URL('./restaurants.json', import.meta.url),
  'utf8',
);
const restaurants = z
  .array(restaurantSchema)
  .nonempty()
  .parse(JSON.parse(file));

const prisma = new PrismaClient({ adapter: new PrismaMariaDb(url) });
const batchSize = 250;

try {
  const awardsInserted = await prisma.$transaction(
    async (tx) => {
      const regionNames = [
        ...new Set(
          restaurants
            .map(({ region }) => region.trim())
            .filter((name) => name.length > 0),
        ),
      ];
      await tx.region.createMany({
        data: regionNames.map((name) => ({ name })),
        skipDuplicates: true,
      });
      const regionIds = new Map(
        (await tx.region.findMany()).map(({ name, id }) => [name, id]),
      );

      const provinceRegions = new Map<string, number>();
      for (const { province, region } of restaurants) {
        const regionId = lookupId(regionIds, region.trim(), 'regions');
        const provinceName = province.trim();
        const existingRegionId = provinceRegions.get(provinceName);
        if (existingRegionId !== undefined && existingRegionId !== regionId) {
          throw new Error(
            `Source assigns province ${provinceName} to multiple regions`,
          );
        }
        provinceRegions.set(provinceName, regionId);
      }

      await tx.province.createMany({
        data: [...provinceRegions].map(([name, regionId]) => ({
          name,
          regionId,
        })),
        skipDuplicates: true,
      });
      const provinces = await tx.province.findMany();
      for (const { name, regionId } of provinces) {
        const sourceRegionId = provinceRegions.get(name);
        if (sourceRegionId !== undefined && sourceRegionId !== regionId) {
          throw new Error(
            `Existing province ${name} belongs to a different region`,
          );
        }
      }
      const provinceIds = new Map(provinces.map(({ name, id }) => [name, id]));

      const districts = new Map<string, { name: string; provinceId: number }>();
      for (const { province, district } of restaurants) {
        const provinceId = lookupId(provinceIds, province.trim(), 'provinces');
        const districtName = district.trim();
        districts.set(`${provinceId}:${districtName}`, {
          name: districtName,
          provinceId,
        });
      }

      await tx.district.createMany({
        data: [...districts.values()],
        skipDuplicates: true,
      });
      const districtIds = new Map(
        (await tx.district.findMany()).map(({ name, provinceId, id }) => [
          `${provinceId}:${name}`,
          id,
        ]),
      );

      const foodTypeNames = [
        ...new Set(
          restaurants
            .flatMap(({ foodTypes }) => foodTypes)
            .map((name) => name.trim())
            .filter((name) => name.length > 0),
        ),
      ];
      await tx.foodType.createMany({
        data: foodTypeNames.map((name) => ({ name })),
        skipDuplicates: true,
      });
      const foodTypeIds = new Map(
        (await tx.foodType.findMany()).map(({ name, id }) => [name, id]),
      );

      let awardsInsertedCount = 0;
      for (let start = 0; start < restaurants.length; start += batchSize) {
        const batch = restaurants.slice(start, start + batchSize);

        await tx.restaurant.createMany({
          data: batch.map((item) => {
            const provinceId = lookupId(
              provinceIds,
              item.province.trim(),
              'provinces',
            );
            const districtId = lookupId(
              districtIds,
              `${provinceId}:${item.district.trim()}`,
              'districts',
            );
            return {
              name: item.nameTh.trim(),
              districtId,
            };
          }),
          skipDuplicates: true,
        });

        const savedRestaurants = await tx.restaurant.findMany({
          where: {
            name: { in: batch.map(({ nameTh }) => nameTh.trim()) },
          },
          select: { id: true, name: true },
        });
        const restaurantIds = new Map(
          savedRestaurants.map(({ name, id }) => [name, id]),
        );

        const foodTypeLinks = batch.flatMap((item) => {
          const restaurantId = restaurantIds.get(item.nameTh.trim());
          if (restaurantId === undefined) return [];
          return [...new Set(item.foodTypes.map((f) => f.trim()))]
            .filter((f) => f.length > 0)
            .map((name) => ({
              restaurantId,
              foodTypeId: lookupId(foodTypeIds, name, 'food_types'),
            }));
        });

        if (foodTypeLinks.length > 0) {
          await tx.restaurantFoodType.createMany({
            data: foodTypeLinks,
            skipDuplicates: true,
          });
        }

        const awards = batch.flatMap((item) => {
          const restaurantId = restaurantIds.get(item.nameTh.trim());
          if (restaurantId === undefined) return [];
          return item.michelinAwards
            .map((entry) => ({
              restaurantId,
              year: entry.year,
              award: (entry.level ?? '').trim(),
            }))
            .filter((entry) => entry.award.length > 0);
        });

        if (awards.length > 0) {
          const existingAwards = await tx.michelinAward.findMany({
            where: {
              restaurantId: {
                in: [...new Set(awards.map(({ restaurantId }) => restaurantId))],
              },
            },
            select: { restaurantId: true, year: true, award: true },
          });
          const existingKeys = new Set(
            existingAwards.map(({ restaurantId, year, award }) =>
              JSON.stringify([restaurantId, year, award]),
            ),
          );
          const newAwards = awards.filter(({ restaurantId, year, award }) => {
            const key = JSON.stringify([restaurantId, year, award]);
            if (existingKeys.has(key)) return false;
            existingKeys.add(key);
            return true;
          });
          if (newAwards.length > 0) {
            const { count } = await tx.michelinAward.createMany({
              data: newAwards.map((entry) => ({
                restaurantId: entry.restaurantId,
                year: entry.year,
                award: entry.award,
              })),
              skipDuplicates: true,
            });
            awardsInsertedCount += count;
          }
        }
      }
      return awardsInsertedCount;
    },
    { timeout: 120_000 },
  );

  console.log(`Seeded restaurant data for ${restaurants.length} restaurants.`);
  console.log(`Inserted ${awardsInserted} new Michelin awards.`);
} finally {
  await prisma.$disconnect();
}