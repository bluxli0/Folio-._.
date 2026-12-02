#include <stdio.h>
#include <stdint.h>

int main(void) {
    printf("Folio 32-bit Native Build Test\n");
    printf("Pointer size: %zu bits\n", sizeof(void*) * 8);
    return 0;
}
