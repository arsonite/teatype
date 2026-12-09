# Copyright (C) 2024-2026 Burak Günaydin
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in
# all copies or substantial portions of the Software.

# Standard-library imports
import re

def slugify(text:str) -> str:
    """
    Converts a given string into a slug format
    
    Args:
        text (str): The input string to be slugified.
    
    Returns:
        str: The slugified version of the input string.
    """
    return re.sub(r'[^a-zA-Z0-9]', '', text).lower().strip()