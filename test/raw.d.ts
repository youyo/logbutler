// vite の `?raw` import（テストの入力ファイルを文字列として読む）。
declare module "*?raw" {
  const content: string;
  export default content;
}

// vite の `import.meta.glob`(テストがディレクトリの全ファイルを読む。例: src/skills/ の import の検査)。
interface ImportMeta {
  glob(
    pattern: string,
    options: { query: "?raw"; import: "default"; eager: true },
  ): Record<string, string>;
}
