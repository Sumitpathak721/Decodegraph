// Source families shared by indexing, section grouping and cross-file analysis.
export const cppFile = /\.(?:c|cc|cp|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+|inl|ipp|tpp|tcc|txx|ixx|cppm|ccm|cxxm)$/i;
export const pythonFile = /\.pyw?$/i;
export const csharpFile = /\.(?:csx?|cake)$/i;
export function pythonModule(file) {
    return file.replace(pythonFile, "").replace(/[/\\]__init__$/, "").replaceAll(/[/\\]/g, ".");
}
export function scriptLanguage(file) {
    if (/\.(?:jsx?|[mc]js)$/i.test(file))
        return "javascript";
    if (/\.(?:tsx?|[mc]ts)$/i.test(file) && !/\.d\.[mc]?ts$/i.test(file))
        return "typescript";
}
