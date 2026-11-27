"""Open a native directory picker in a short-lived process."""

import json
import tkinter as tk
from tkinter import filedialog


def main():
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
        path = filedialog.askdirectory(parent=root, mustexist=True, title="选择照片文件夹")
        print(json.dumps(path or None))
    finally:
        root.destroy()


if __name__ == "__main__":
    main()
