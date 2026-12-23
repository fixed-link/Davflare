import { vi, type Mock } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import TextPadDrawer from "../../TextPadDrawer";
import { useUploadEnqueue } from "../transferQueue";
import { setLang, strings } from "../strings";

vi.mock("../transferQueue", () => ({
  useUploadEnqueue: vi.fn(),
}));

const mockEnqueue = useUploadEnqueue as unknown as Mock;

beforeEach(() => {
  setLang("zh");
  mockEnqueue.mockReset();
  mockEnqueue.mockReturnValue(vi.fn());
});

describe("TextPadDrawer", () => {
  test("空内容不能保存", () => {
    const enqueue = vi.fn();
    mockEnqueue.mockReturnValue(enqueue);
    render(<TextPadDrawer open setOpen={vi.fn()} cwd="docs/" onUpload={vi.fn()} />);
    fireEvent.click(screen.getByText(strings.saveAndUpload));
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("输入内容保存并入队", () => {
    const enqueue = vi.fn();
    mockEnqueue.mockReturnValue(enqueue);
    const setOpen = vi.fn();
    render(<TextPadDrawer open setOpen={setOpen} cwd="docs/" onUpload={vi.fn()} />);

    fireEvent.change(screen.getByLabelText(strings.noteContent), {
      target: { value: "hello world" },
    });
    fireEvent.change(screen.getByLabelText(strings.fileName), {
      target: { value: "a/b.txt" },
    });
    fireEvent.click(screen.getByText(strings.saveAndUpload));

    expect(enqueue).toHaveBeenCalledTimes(1);
    const { file, basedir } = enqueue.mock.calls[0][0];
    expect(file.name).toBe("a_b.txt");
    expect(file.type).toBe("text/plain");
    expect(basedir).toBe("docs/");
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  test("传入 onEnqueue 时遵循冲突策略：跳过（返回 0）保留内容不关抽屉，入队成功则清空关闭", () => {
    const setOpen = vi.fn();
    const onEnqueue = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1);
    render(
      <TextPadDrawer
        open
        setOpen={setOpen}
        cwd="docs/"
        onUpload={vi.fn()}
        onEnqueue={onEnqueue}
      />
    );

    const contentInput = screen.getByLabelText(strings.noteContent) as HTMLTextAreaElement;
    fireEvent.change(contentInput, { target: { value: "keep me" } });
    fireEvent.click(screen.getByText(strings.saveAndUpload));

    expect(onEnqueue).toHaveBeenCalledTimes(1);
    expect(setOpen).not.toHaveBeenCalled();
    expect(contentInput.value).toBe("keep me");

    fireEvent.click(screen.getByText(strings.saveAndUpload));
    expect(onEnqueue).toHaveBeenCalledTimes(2);
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(contentInput.value).toBe("");
  });
});
