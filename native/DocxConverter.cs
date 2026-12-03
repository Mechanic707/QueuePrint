using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using Microsoft.Win32;

namespace QueuePrint.Native;

internal static class DocxConverter
{
    // A fresh, private profile prevents conversion from attaching to a user's
    // open LibreOffice session. Only the process we start is ever terminated.
    internal static object Convert(Request request)
    {
        if (request.Paths is not { Count: 1 } || !Path.IsPathFullyQualified(request.Paths[0]) ||
            !Path.GetExtension(request.Paths[0]).Equals(".docx", StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrWhiteSpace(request.OutputPath) || !Path.IsPathFullyQualified(request.OutputPath) ||
            !Path.GetExtension(request.OutputPath).Equals(".pdf", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_REQUEST", "convert-docx 需要一个绝对 DOCX 路径和绝对 PDF outputPath。");

        string source = Path.GetFullPath(request.Paths[0]), output = Path.GetFullPath(request.OutputPath);
        if (!File.Exists(source)) throw new RequestException("DOCX_NOT_FOUND", "DOCX 文件不存在或无法访问。");
        if (File.Exists(output)) throw new RequestException("DOCX_OUTPUT_EXISTS", "转换目标已存在，请使用新的缓存路径。");
        Validate(source);
        string? executable = FindLibreOffice();
        if (executable is null)
            throw new RequestException("DOCX_CONVERTER_MISSING", "DOCX 转换需要本机安装 LibreOffice。请先安装 LibreOffice 后重新导入，或将文档另存为 PDF 后导入。");

        string parent = Path.GetDirectoryName(output)!;
        Directory.CreateDirectory(parent);
        string work = Path.GetFullPath(Path.Combine(parent, ".queueprint-docx-" + Guid.NewGuid().ToString("N")));
        if (!work.StartsWith(Path.GetFullPath(parent).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_REQUEST", "无效的转换缓存目录。");
        Directory.CreateDirectory(work);
        try
        {
            // Read-only import works from this private copy; Office lock files
            // or format repair can never touch the original document directory.
            string input = Path.Combine(work, "document.docx"), profile = Path.Combine(work, "profile"), converted = Path.Combine(work, "document.pdf");
            File.Copy(source, input, overwrite: false);
            Directory.CreateDirectory(Path.Combine(profile, "user"));
            File.WriteAllText(Path.Combine(profile, "user", "registrymodifications.xcu"),
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><oor:items xmlns:oor=\"http://openoffice.org/2001/registry\"><item oor:path=\"/org.openoffice.Office.Common/Security/Scripting\"><prop oor:name=\"MacroSecurityLevel\" oor:op=\"fuse\"><value>3</value></prop></item></oor:items>", new UTF8Encoding(false));
            var start = new ProcessStartInfo(executable)
            {
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = work,
            };
            foreach (string argument in new[] { "-env:UserInstallation=" + new Uri(profile + Path.DirectorySeparatorChar).AbsoluteUri,
                "--headless", "--nologo", "--nodefault", "--norestore", "--convert-to", "pdf:writer_pdf_Export", "--outdir", work, input })
                start.ArgumentList.Add(argument);
            using var process = Process.Start(start) ?? throw new RequestException("DOCX_CONVERSION_FAILED", "无法启动本地 DOCX 转换程序。");
            var stdout = process.StandardOutput.ReadToEndAsync();
            var stderr = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(90_000))
            {
                try { process.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                process.WaitForExit(5000);
                throw new RequestException("DOCX_CONVERSION_TIMEOUT", "DOCX 转换超时，请检查文件是否需要密码或包含异常内容后重新导入。");
            }
            // Drain redirected streams but do not expose local paths or raw
            // document content in user-facing conversion errors.
            Task.WaitAll([stdout, stderr], 5000);
            if (process.ExitCode != 0 || !File.Exists(converted))
                throw new RequestException("DOCX_CONVERSION_FAILED", "DOCX 无法转换，请检查文档是否损坏、加密，或先在 Word/WPS 中另存为 PDF。");
            using (var check = File.OpenRead(converted))
            {
                Span<byte> header = stackalloc byte[5];
                if (check.Read(header) != 5 || !header.SequenceEqual("%PDF-"u8))
                    throw new RequestException("DOCX_CONVERSION_FAILED", "DOCX 转换没有生成有效 PDF，请检查文档后重新导入。");
            }
            File.Move(converted, output, overwrite: false);
            return new { outputPath = output, engine = "libreoffice" };
        }
        finally
        {
            // work is a newly created, fixed-prefix child of the explicitly
            // requested output directory. Never recurse through a computed root.
            if (Path.GetFileName(work).StartsWith(".queueprint-docx-", StringComparison.Ordinal) &&
                Path.GetDirectoryName(work)!.Equals(Path.GetFullPath(parent).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase))
            {
                try { Directory.Delete(work, recursive: true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }

    private static void Validate(string source)
    {
        try
        {
            using var stream = File.OpenRead(source);
            Span<byte> header = stackalloc byte[8];
            int count = stream.Read(header); stream.Position = 0;
            if (count == 8 && header.SequenceEqual(new byte[] { 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1 }))
                throw new RequestException("DOCX_PASSWORD_REQUIRED", "此 DOCX 可能已加密，请先在 Word/WPS 中解除密码后重新导入。");
            using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
            if (archive.GetEntry("[Content_Types].xml") is null || archive.GetEntry("word/document.xml") is not { } document || document.Length > 32_000_000)
                throw new RequestException("INVALID_DOCX", "文件不是有效 DOCX，或文档内容过大。");
            if (archive.Entries.Any(entry => entry.FullName.EndsWith("vbaProject.bin", StringComparison.OrdinalIgnoreCase)))
                throw new RequestException("INVALID_DOCX", "请将文档另存为不包含宏的 DOCX 或 PDF 后重新导入。");
            // Do not let conversion resolve external templates/images/OLE from
            // network locations. Normal clickable hyperlinks remain usable.
            foreach (var entry in archive.Entries.Where(entry => entry.FullName.EndsWith(".rels", StringComparison.OrdinalIgnoreCase)))
            {
                if (entry.Length > 2_000_000) throw new RequestException("INVALID_DOCX", "DOCX 关系数据过大。");
                using var xml = entry.Open();
                using var reader = XmlReader.Create(xml, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = 2_000_000 });
                var relationships = XDocument.Load(reader);
                if (relationships.Descendants().Any(element => element.Name.LocalName == "Relationship" &&
                    string.Equals((string?)element.Attribute("TargetMode"), "External", StringComparison.OrdinalIgnoreCase) &&
                    !((string?)element.Attribute("Type") ?? "").EndsWith("/hyperlink", StringComparison.OrdinalIgnoreCase)))
                    throw new RequestException("DOCX_EXTERNAL_CONTENT", "DOCX 引用了外部模板或资源，请先在 Word/WPS 中将其嵌入文档或另存为 PDF 后重新导入。");
            }
        }
        catch (InvalidDataException) { throw new RequestException("INVALID_DOCX", "DOCX 文件已损坏或格式不正确。"); }
        catch (XmlException) { throw new RequestException("INVALID_DOCX", "DOCX 内部格式不正确。"); }
    }

    private static string? FindLibreOffice()
    {
        var candidates = new List<string>();
        foreach (string root in new[] { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) })
            if (!string.IsNullOrWhiteSpace(root)) candidates.Add(Path.Combine(root, "LibreOffice", "program", "soffice.com"));
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view);
            using var key = machine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\soffice.exe");
            if (key?.GetValue(null) is string registered && !string.IsNullOrWhiteSpace(registered)) candidates.Add(registered.Trim('"'));
        }
        foreach (string directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            candidates.Add(Path.Combine(directory.Trim('"'), "soffice.com"));
        foreach (string candidate in candidates.ToArray())
        {
            string console = Path.ChangeExtension(candidate, ".com");
            if (File.Exists(console)) return console;
            if (File.Exists(candidate)) return candidate;
            string exe = Path.ChangeExtension(candidate, ".exe");
            if (File.Exists(exe)) return exe;
        }
        return null;
    }
}
