# NestJS, @ycforge/ydb-orm-nestjs и serverless

Проверяемая сборка: `yarn test:package` из корня репозитория. Команда сначала
собирает библиотеку, затем компилирует этот пример через tsc с
`experimentalDecorators` и **`emitDecoratorMetadata: true`**, после чего
передаёт JavaScript в esbuild. Smoke-тест создаёт настоящий Nest application
context и проверяет constructor DI; подключения к БД не требуется.

Сборка TypeScript напрямую через esbuild не создаёт `design:paramtypes`.
Используйте tsc перед esbuild или явные `@Inject(TOKEN)` для **всех** параметров
DI. Вариант с tsc проверяется в CI на Node 22.18 и 24.

В `packages/ydb-orm-nestjs/scripts/package-smoke.mjs` задано
`packages: 'external'`. Поэтому зависимости Nest, class-transformer и optional
transports не разрешаются внутри bundle: не нужны alias для
`class-transformer/storage` и установка неиспользуемых
`@nestjs/microservices`/`@nestjs/websockets`. Вместе с bundle поставляйте
production node_modules и package.json (`type: module`). Это намеренно не
самодостаточный однофайловый bundle.

## Сборка именно этого примера

Из корня репозитория сборку и smoke именно этого примера выполняет
`yarn test:package`:

```bash
yarn test:package
```

Команда собирает оба пакета, компилирует serverless-пример через tsc, собирает
esbuild-bundle и запускает smoke-тест.

`yarn examples:build` (и `yarn workspace @ycforge/ydb-orm-nestjs examples:build`)
этот пример **не собирает**: `packages/ydb-orm-nestjs/examples/tsconfig.json`
явно исключает `serverless-nest`.

Ручные шаги из каталога Nest-пакета:

```bash
cd packages/ydb-orm-nestjs
yarn build

# tsc: src/main.ts → .tmp/serverless-nest/main.js (+ design:paramtypes)
yarn tsc -p examples/serverless-nest/tsconfig.json

# esbuild: сохраняет внешние npm-зависимости
yarn esbuild .tmp/serverless-nest/main.js \
  --bundle --platform=node --target=node22 --format=esm \
  --packages=external --outfile=.tmp/serverless-nest/bundle.mjs

# Smoke: настоящий Nest application context без БД
node --input-type=module -e \
  "import('./.tmp/serverless-nest/bundle.mjs').then((m) => m.smoke())"
```

Фактические пути этого примера:

- исходник — `examples/serverless-nest/src/main.ts`;
- tsconfig — `examples/serverless-nest/tsconfig.json`
  (`outDir: "../../.tmp/serverless-nest"`, `rootDir: "src"`);
- tsc-вывод — `packages/ydb-orm-nestjs/.tmp/serverless-nest/main.js`;
- bundle — `packages/ydb-orm-nestjs/.tmp/serverless-nest/bundle.mjs`.

## Свой consumer-проект с `dist/main.js`

Если в приложении нужен привычный `dist/main.js`, заведите отдельный
`tsconfig.consumer.json` (или поправьте `outDir`/`rootDir`):

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "strict": true,
    "skipLibCheck": true,
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src/**/*.ts"]
}
```

```sh
yarn add @ycforge/ydb-orm @ycforge/ydb-orm-nestjs
yarn tsc -p tsconfig.consumer.json
yarn esbuild dist/main.js --bundle --platform=node --target=node22 \
  --format=esm --packages=external --outfile=package/main.mjs
# В package/ также положите package.json и production node_modules.
```

Handler платформы и HTTP-адаптер подключаются отдельно: пример проверяет сборку
и DI ORM/Nest, а не интеграцию с конкретным коннектором облачных функций.
Используйте базовый образ Node **22.18 или новее**, например `node:22.18.0-slim`.
Node 20.19 может поддерживать require(esm), но это не означает поддержку всех
API Node, используемых библиотекой и SDK. Требование engines не понижается.
